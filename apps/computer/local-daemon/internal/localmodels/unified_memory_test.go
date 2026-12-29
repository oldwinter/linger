package localmodels

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestUnifiedMemoryBudgetAndConcurrencyLimits(t *testing.T) {
	t.Parallel()
	// 16 GiB Mac must stay single-concurrency even for small models.
	b16 := ComputeUnifiedMemoryBudget(16<<30, 12<<30)
	if !b16.Constrained24GB {
		t.Fatalf("16 GiB budget should be constrained: %+v", b16)
	}
	if got := b16.MaxSafeConcurrency(4<<30, 2); got != 1 {
		t.Fatalf("16 GiB MaxSafeConcurrency(4GB, 2) = %d, want 1", got)
	}

	// 24 GiB Apple Silicon Mac with 17.76 GiB Metal working set caps ceiling at 15 GiB.
	b24 := ComputeUnifiedMemoryBudget(24<<30, 19_070_000_000)
	if !b24.Constrained24GB {
		t.Fatalf("24 GiB budget should be constrained: %+v", b24)
	}
	if b24.SafeCeiling != UnifiedMemory24GiBSafeCeilingBytes {
		t.Fatalf("24 GiB SafeCeiling = %d, want %d", b24.SafeCeiling, UnifiedMemory24GiBSafeCeilingBytes)
	}
	// 6.2 GB Qwen3.5-9B fits with >3 GiB headroom -> allows 2 concurrent requests.
	if got := b24.MaxSafeConcurrency(6_200_000_000, 4); got != 2 {
		t.Fatalf("24 GiB MaxSafeConcurrency(6.2GB, 4) = %d, want 2", got)
	}
	// 13.5 GB (~12.6 GiB) gpt-oss-20b exceeds 15 GiB - 3 GiB reserve -> capped to 1.
	if got := b24.MaxSafeConcurrency(13_500_000_000, 2); got != 1 {
		t.Fatalf("24 GiB MaxSafeConcurrency(13.5GB, 2) = %d, want 1", got)
	}

	// 64 GiB Mac keeps configured concurrency.
	b64 := ComputeUnifiedMemoryBudget(64<<30, 48<<30)
	if b64.Constrained24GB {
		t.Fatalf("64 GiB budget should not be constrained24GB: %+v", b64)
	}
	if got := b64.MaxSafeConcurrency(20<<30, 4); got != 4 {
		t.Fatalf("64 GiB MaxSafeConcurrency(20GB, 4) = %d, want 4", got)
	}
}

func TestMulPercentFloor(t *testing.T) {
	t.Parallel()
	cases := []struct {
		v    uint64
		pct  uint64
		want uint64
	}{
		{0, 85, 0},
		{1, 85, 0},
		{2, 85, 1},
		{99, 85, 84},
		{100, 85, 85},
		{19_069_665_280, 85, 16_209_215_488},
		{math.MaxUint64/85 + 1, 85, ((math.MaxUint64/85+1)/100)*85 + ((((math.MaxUint64/85 + 1) % 100) * 85) / 100)},
		{math.MaxUint64, 0, 0},
		{math.MaxUint64, 85, 15_679_732_462_653_118_872},
		{math.MaxUint64, 100, math.MaxUint64},
		{math.MaxUint64, 150, math.MaxUint64},
	}
	for _, tc := range cases {
		if got := mulPercentFloor(tc.v, tc.pct); got != tc.want {
			t.Errorf("mulPercentFloor(%d, %d) = %d, want %d", tc.v, tc.pct, got, tc.want)
		}
	}
}

func TestUnifiedMemoryBudgetOverflowAndLowCeilingGuards(t *testing.T) {
	t.Parallel()

	// Zero total memory stays unconstrained and leaves SafeCeiling at zero.
	bZero := ComputeUnifiedMemoryBudget(0, 16<<30)
	if bZero.SafeCeiling != 0 || bZero.Constrained24GB {
		t.Errorf("ComputeUnifiedMemoryBudget(0, 16GiB) = %+v, want zero SafeCeiling and Constrained24GB=false", bZero)
	}
	if got := bZero.MaxSafeConcurrency(10<<30, 4); got != 4 {
		t.Errorf("zero-total MaxSafeConcurrency(10GiB, 4) = %d, want 4", got)
	}

	// Huge Metal working set must never overflow uint64 and wrap below 15 GiB.
	b24Wrap := ComputeUnifiedMemoryBudget(24<<30, math.MaxUint64/85+2)
	if b24Wrap.SafeCeiling != UnifiedMemory24GiBSafeCeilingBytes {
		t.Errorf("ComputeUnifiedMemoryBudget(24GiB, MaxUint64/85+2).SafeCeiling = %d, want %d", b24Wrap.SafeCeiling, UnifiedMemory24GiBSafeCeilingBytes)
	}

	b24Max := ComputeUnifiedMemoryBudget(24<<30, math.MaxUint64)
	if b24Max.SafeCeiling != UnifiedMemory24GiBSafeCeilingBytes {
		t.Errorf("ComputeUnifiedMemoryBudget(24GiB, MaxUint64).SafeCeiling = %d, want %d", b24Max.SafeCeiling, UnifiedMemory24GiBSafeCeilingBytes)
	}

	// Huge total + huge Metal working set must preserve exact floor(85% of MaxUint64).
	const wantMax85 uint64 = 15_679_732_462_653_118_872
	bMax := ComputeUnifiedMemoryBudget(math.MaxUint64, math.MaxUint64)
	if bMax.SafeCeiling != wantMax85 {
		t.Errorf("ComputeUnifiedMemoryBudget(MaxUint64, MaxUint64).SafeCeiling = %d, want %d", bMax.SafeCeiling, wantMax85)
	}

	// Tiny Metal working set (1 byte -> floor(85%)=0) does not zero out tier ceiling.
	b24TinyMetal := ComputeUnifiedMemoryBudget(24<<30, 1)
	if b24TinyMetal.SafeCeiling != UnifiedMemory24GiBSafeCeilingBytes {
		t.Errorf("ComputeUnifiedMemoryBudget(24GiB, 1).SafeCeiling = %d, want %d", b24TinyMetal.SafeCeiling, UnifiedMemory24GiBSafeCeilingBytes)
	}

	// MaxSafeConcurrency must not wrap modelBytes + reserve on uint64 overflow.
	b24 := ComputeUnifiedMemoryBudget(24<<30, 19_069_665_280)
	if got := b24.MaxSafeConcurrency(math.MaxUint64, 4); got != 1 {
		t.Errorf("24 GiB MaxSafeConcurrency(MaxUint64, 4) = %d, want 1", got)
	}
	if got := b24.MaxSafeConcurrency(math.MaxUint64-UnifiedMemoryConcurrencyReserveBytes+1, 4); got != 1 {
		t.Errorf("24 GiB MaxSafeConcurrency(MaxUint64-reserve+1, 4) = %d, want 1", got)
	}

	// Exact boundary: SafeCeiling - reserve fits concurrency 2; +1 byte caps to 1.
	boundary := b24.SafeCeiling - UnifiedMemoryConcurrencyReserveBytes
	if got := b24.MaxSafeConcurrency(boundary, 4); got != 2 {
		t.Errorf("24 GiB MaxSafeConcurrency(SafeCeiling-reserve, 4) = %d, want 2", got)
	}
	if got := b24.MaxSafeConcurrency(boundary+1, 4); got != 1 {
		t.Errorf("24 GiB MaxSafeConcurrency(SafeCeiling-reserve+1, 4) = %d, want 1", got)
	}

	// Low ceiling (<= reserve) must cap to 1 even when modelBytes == 0.
	bLow := ComputeUnifiedMemoryBudget(24<<30, 3<<30)
	if got := bLow.MaxSafeConcurrency(0, 4); got != 1 {
		t.Errorf("24 GiB low-ceiling (3 GiB Metal) MaxSafeConcurrency(0, 4) = %d, want 1", got)
	}
	if got := bLow.MaxSafeConcurrency(1<<30, 4); got != 1 {
		t.Errorf("24 GiB low-ceiling (3 GiB Metal) MaxSafeConcurrency(1GiB, 4) = %d, want 1", got)
	}

	// Exact reserve ceiling (SafeCeiling == UnifiedMemoryConcurrencyReserveBytes) also caps to 1.
	bExactReserve := UnifiedMemoryBudget{
		TotalBytes:      24 << 30,
		SafeCeiling:     UnifiedMemoryConcurrencyReserveBytes,
		Constrained24GB: true,
	}
	if got := bExactReserve.MaxSafeConcurrency(0, 4); got != 1 {
		t.Errorf("24 GiB SafeCeiling==reserve MaxSafeConcurrency(0, 4) = %d, want 1", got)
	}
	if got := bExactReserve.MaxSafeConcurrency(0, 0); got != 0 {
		t.Errorf("MaxSafeConcurrency(0, 0) = %d, want 0", got)
	}
	if got := bExactReserve.MaxSafeConcurrency(0, 1); got != 1 {
		t.Errorf("MaxSafeConcurrency(0, 1) = %d, want 1", got)
	}
}

func TestOMLXConfigForbidsMCPConfig(t *testing.T) {
	t.Parallel()
	for _, extra := range [][]string{
		{"--mcp-config", "/tmp/mcp.json"},
		{"--mcp-config=/tmp/mcp.json"},
	} {
		cfg := OMLXConfig{
			BinaryPath: "/usr/local/bin/omlx",
			Host:       "127.0.0.1",
			Port:       8000,
			ExtraArgs:  extra,
		}
		if err := cfg.Validate(); err == nil || !strings.Contains(err.Error(), "--mcp-config") {
			t.Fatalf("Validate(%v) = %v, want --mcp-config refusal", extra, err)
		}
		if _, err := cfg.ServeArgs(); err == nil {
			t.Fatalf("ServeArgs(%v) succeeded, want error", extra)
		}
	}
}

func TestOMLXIdleUnloadStallHealthAndNonBlockingConcurrency(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	modelsLoaded := true
	stalled := false
	var unloadPaths []string
	var idleTTLSetting int
	var probeChatCalls atomic.Int32

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		mu.Lock()
		isLoaded := modelsLoaded
		isStalled := stalled
		mu.Unlock()

		switch {
		case r.URL.Path == "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.URL.Path == "/admin/api/activity":
			if isStalled {
				_, _ = w.Write([]byte(`{"waiting":0,"prefilling":1,"generating":0,"active_requests":1,"oldest_active_seconds":120,"completed_requests":1,"total_generated_tokens":10}`))
				return
			}
			_, _ = w.Write([]byte(`{"waiting":0,"prefilling":0,"generating":0,"active_requests":0,"completed_requests":2,"total_generated_tokens":200}`))
		case r.URL.Path == "/v1/models":
			if !isLoaded {
				_, _ = w.Write([]byte(`{"object":"list","data":[]}`))
				return
			}
			_, _ = w.Write([]byte(`{
				"object": "list",
				"data": [
					{"id":"mlx-community/Qwen3.5-9B-oQ4e","context_length":32768,"memory_bytes":6200000000},
					{"id":"gpt-oss-20b-MXFP4-Q8","context_length":65536,"memory_bytes":13800000000}
				]
			}`))
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/admin/api/models/") && strings.HasSuffix(r.URL.Path, "/unload"):
			if r.Header.Get(OMLXCacheStoreHeader) != OMLXCacheStoreOff {
				http.Error(w, "missing cache store off header", http.StatusBadRequest)
				return
			}
			mu.Lock()
			unloadPaths = append(unloadPaths, r.URL.EscapedPath())
			modelsLoaded = false
			mu.Unlock()
			_, _ = w.Write([]byte(`{"status":"unloaded"}`))
		case r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/admin/api/models/") && strings.HasSuffix(r.URL.Path, "/settings"):
			var raw map[string]any
			_ = json.NewDecoder(r.Body).Decode(&raw)
			if _, hasLegacy := raw["idle_ttl"]; hasLegacy {
				http.Error(w, `{"detail":"extra fields not permitted: idle_ttl"}`, http.StatusUnprocessableEntity)
				return
			}
			if ttlVal, ok := raw["ttl_seconds"].(float64); ok {
				mu.Lock()
				idleTTLSetting = int(ttlVal)
				mu.Unlock()
			}
			_, _ = w.Write([]byte(`{"status":"updated"}`))
		case r.URL.Path == "/v1/chat/completions":
			probeChatCalls.Add(1)
			if r.Header.Get(OMLXCacheStoreHeader) != OMLXCacheStoreOff {
				http.Error(w, "missing cache store off header", http.StatusBadRequest)
				return
			}
			_, _ = w.Write([]byte(`{"choices":[{"message":{"role":"assistant","content":"OK"}}]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	clock := newTestClock(time.Date(2026, 12, 5, 9, 0, 0, 0, time.UTC))
	backend, err := NewOMLXBackend(OMLXConfig{
		BaseURL:          server.URL,
		APIKey:           "omlx-test-key",
		TotalMemoryBytes: 24 << 30,
		StallTimeout:     30 * time.Second,
		Now:              clock.Now,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })

	record := &recorder{}
	library := New(Options{
		Tool:                 nil,
		StateDirectory:       t.TempDir(),
		Backends:             []LocalModelBackend{backend},
		Publish:              record.publish,
		RuntimeChanged:       record.runtimeChanged,
		IdleUnloadTTL:        10 * time.Minute,
		IdleSweepInterval:    time.Hour,
		HostTotalMemoryBytes: 24 << 30,
		Now:                  clock.Now,
	})
	t.Cleanup(library.Close)

	snap := library.Refresh(context.Background())
	if !snap.Available || len(snap.Models) != 2 {
		t.Fatalf("snapshot = available:%v models:%d", snap.Available, len(snap.Models))
	}
	// Non-blocking oMLX concurrency: no loading overlay, no blanked Endpoint, no blocking parallel probe.
	if probeChatCalls.Load() != 0 {
		t.Fatalf("expected 0 blocking concurrency probe calls for oMLX, got %d", probeChatCalls.Load())
	}
	qwen := snap.Models[0]
	gptOss := snap.Models[1]
	if qwen.State != "loaded" || qwen.Endpoint == nil || qwen.ConcurrencyProbing != nil {
		t.Fatalf("qwen should stay loaded without blocking probe overlay: %+v", qwen)
	}
	if qwen.Concurrency == nil || *qwen.Concurrency != 2 {
		t.Fatalf("qwen (6.2GB on 24GB) concurrency = %v, want 2", qwen.Concurrency)
	}
	if gptOss.State != "loaded" || gptOss.Endpoint == nil || gptOss.Concurrency == nil || *gptOss.Concurrency != 1 {
		t.Fatalf("gpt-oss (13.8GB on 24GB) should be capped to concurrency=1 without probing: %+v", gptOss)
	}

	// BackendAuthProvider resolves served model ID and key without library/models/*.json.
	reqModel, apiKey, ok := library.lookupProbeAuth(qwen, qwen.Endpoint.BaseURL)
	if !ok || reqModel != "mlx-community/Qwen3.5-9B-oQ4e" || apiKey != "omlx-test-key" {
		t.Fatalf("lookupProbeAuth = (%q, %q, %v), want (mlx-community/Qwen3.5-9B-oQ4e, omlx-test-key, true)", reqModel, apiKey, ok)
	}

	// ConfigureModelIdleTTL pushes engine-level idle_ttl cleanly.
	if err := backend.ConfigureModelIdleTTL(context.Background(), qwen.ID, 5*time.Minute); err != nil {
		t.Fatalf("ConfigureModelIdleTTL: %v", err)
	}
	mu.Lock()
	gotTTL := idleTTLSetting
	mu.Unlock()
	if gotTTL != 300 {
		t.Fatalf("idleTTLSetting = %d, want 300", gotTTL)
	}

	// Two-level health check: healthy initially; a first poll carrying only
	// wall-clock oldest_active_seconds without last_activity_age_seconds sets a
	// watermark without false-killing, and sustained zero-progress past
	// StallTimeout makes IsLoadedHealthy=false even though /health is 200.
	if !library.IsLoadedHealthy(context.Background(), qwen.PiModel) {
		t.Fatal("IsLoadedHealthy = false before stall, want true")
	}
	mu.Lock()
	stalled = true
	mu.Unlock()
	if !library.IsLoadedHealthy(context.Background(), qwen.PiModel) {
		t.Fatal("IsLoadedHealthy = false on first active poll with wall-clock oldest_active_seconds only, want true")
	}
	clock.Advance(31 * time.Second)
	if library.IsLoadedHealthy(context.Background(), qwen.PiModel) {
		t.Fatal("IsLoadedHealthy = true while /admin/api/activity reports stalled inference loop, want false")
	}
	mu.Lock()
	stalled = false
	mu.Unlock()
	backend.Telemetry().ResetStallDetector()

	// Idle sweeper unloads oMLX models via IdleUnloadableBackend after TTL (preserving SSD KV).
	clock.Advance(11 * time.Minute)
	library.sweepIdleModels()
	mu.Lock()
	gotUnloads := append([]string(nil), unloadPaths...)
	mu.Unlock()
	if len(gotUnloads) == 0 {
		t.Fatal("expected idle sweeper to call oMLX /admin/api/models/.../unload")
	}
	if !strings.Contains(gotUnloads[0], "Qwen3.5-9B-oQ4e") && !strings.Contains(gotUnloads[0], "gpt-oss-20b") {
		t.Fatalf("unexpected unload path: %v", gotUnloads)
	}
}

func TestEngineSupportsNativeJSONSchemaCapability(t *testing.T) {
	t.Parallel()
	cases := []struct {
		engine string
		want   bool
	}{
		{"llama.cpp", true},
		{EngineOMLX, true},
		{EngineMLX, true},
		{"polystrata", false},
		{"strata", false},
		{"", false},
	}
	for _, tc := range cases {
		if got := EngineSupportsNativeJSONSchema(tc.engine); got != tc.want {
			t.Fatalf("EngineSupportsNativeJSONSchema(%q) = %v, want %v", tc.engine, got, tc.want)
		}
	}

	// Verify Library.SupportsNativeJSONSchema covers both mlx and omlx engines.
	lib := &Library{
		current: &wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{
				{ID: "m-mlx", PiModel: "localmodels-lib-mlx/qwen", Engine: EngineMLX, State: "loaded"},
				{ID: "m-omlx", PiModel: "localmodels-lib-omlx/qwen", Engine: EngineOMLX, State: "loaded"},
				{ID: "m-llama", PiModel: "localmodels-lib-llama/qwen", Engine: "llama.cpp", State: "loaded"},
				{ID: "m-poly", PiModel: "localmodels-lib-poly/qwen", Engine: "polystrata", State: "loaded"},
			},
		},
	}
	if !lib.SupportsNativeJSONSchema("localmodels-lib-mlx/qwen", false) {
		t.Fatal("expected mlx model to support native JSON schema")
	}
	if !lib.SupportsNativeJSONSchema("localmodels-lib-omlx/qwen", false) {
		t.Fatal("expected omlx model to support native JSON schema")
	}
	if !lib.SupportsNativeJSONSchema("localmodels-lib-llama/qwen", false) {
		t.Fatal("expected llama.cpp model to support native JSON schema")
	}
	if lib.SupportsNativeJSONSchema("localmodels-lib-poly/qwen", false) {
		t.Fatal("expected polystrata model not to advertise native JSON schema by default")
	}
}
