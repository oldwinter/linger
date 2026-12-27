package localmodels

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const telemetryPromptSecret = "SECRET_PROMPT_TEXT_SHOULD_NOT_LEAK"
const telemetryNextTokenSecret = "SECRET_NEXT_TOKEN_SHOULD_NOT_LEAK"
const telemetryAPIKey = "telemetry-secret-key"

func TestScrapeEngineTelemetryStripsPromptsAndParsesMetrics(t *testing.T) {
	t.Parallel()
	var hits atomic.Int32
	var authHits atomic.Int32
	var missingAuth atomic.Int32
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.Header.Get("Authorization") == "Bearer "+telemetryAPIKey {
			authHits.Add(1)
		} else if r.Header.Get("Authorization") == "" {
			missingAuth.Add(1)
		}
		switch r.URL.Path {
		case "/slots":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[
				{"id":0,"is_processing":true,"n_ctx":4096,"n_past":12,"n_decoded":3,"t_token_generation":18.5,"prompt":"` + telemetryPromptSecret + `","next_token":[{"text":"` + telemetryNextTokenSecret + `"}]},
				{"id":1,"is_processing":false,"n_ctx":2048}
			]`))
		case "/metrics":
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write([]byte(`# HELP llamacpp:prompt_tokens_total processed prompt tokens
# TYPE llamacpp:prompt_tokens_total counter
llamacpp:requests_processing 2
llamacpp:requests_deferred 1
llamacpp:prompt_tokens_total 120
llamacpp:tokens_predicted_total 45
llamacpp:prompt_seconds_total 1.5
llamacpp:tokens_predicted_seconds_total 0.25
llamacpp:kv_cache_usage_ratio{id="0"} 0.125
llamacpp:n_busy_slots_per_decode 1
`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(engine.Close)

	fake := newFakeTool(t)
	keyFile := filepath.Join(t.TempDir(), "api-key")
	if err := os.WriteFile(keyFile, []byte(telemetryAPIKey+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	writeRuntimeIndex(t, fake.state, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{
				"id":                    testModel,
				"state":                 "loaded",
				"pool":                  "gpu:0",
				"engine":                "llama.cpp",
				"base_url":              engine.URL + "/v1",
				"health_url":            engine.URL + "/health",
				"slots_url":             engine.URL + "/slots",
				"metrics_url":           engine.URL + "/metrics",
				"metrics_requires_auth": true,
				"api_key_file":          keyFile,
			},
		},
	})
	library := &Library{toolHandle: NewToolHandle(&fake.tool)}
	snapshot, err := library.ScrapeEngineTelemetry(context.Background())
	if err != nil {
		t.Fatalf("scrape failed: %v", err)
	}
	if calls := recordedCalls(fake); len(calls) != 0 {
		t.Fatalf("expected 0 Python executions, got %v", calls)
	}
	if hits.Load() != 2 || authHits.Load() != 2 || missingAuth.Load() != 0 {
		t.Fatalf("hits=%d auth=%d missing=%d", hits.Load(), authHits.Load(), missingAuth.Load())
	}
	if !snapshot.Available || len(snapshot.Models) != 1 {
		t.Fatalf("unexpected snapshot: %+v", snapshot)
	}
	model := snapshot.Models[0]
	if model.ID != testModel || model.Engine != "llama.cpp" || model.Pool != "gpu:0" || model.Basis != EngineTelemetryBasisRuntimeIndex {
		t.Fatalf("unexpected model identity: %+v", model)
	}
	if !model.SlotsAvailable || !model.MetricsAvailable || model.Slots == nil || model.Metrics == nil {
		t.Fatalf("expected both scrapes, got %+v", model)
	}
	if model.Slots.TotalSlots != 2 || model.Slots.BusySlots != 1 || model.Slots.IdleSlots != 1 || len(model.Slots.Slots) != 2 {
		t.Fatalf("unexpected slot totals: %+v", model.Slots)
	}
	slot := model.Slots.Slots[0]
	if slot.ID != 0 || !slot.IsProcessing || slot.NCtx == nil || *slot.NCtx != 4096 || slot.NPast == nil || *slot.NPast != 12 || slot.NDecoded == nil || *slot.NDecoded != 3 || slot.TTokenGeneration == nil || *slot.TTokenGeneration != 18.5 {
		t.Fatalf("unexpected slot: %+v", slot)
	}
	assertFloat(t, model.Metrics.RequestsProcessing, 2)
	assertFloat(t, model.Metrics.RequestsDeferred, 1)
	assertFloat(t, model.Metrics.PromptTokensTotal, 120)
	assertFloat(t, model.Metrics.TokensPredictedTotal, 45)
	assertFloat(t, model.Metrics.PromptSecondsTotal, 1.5)
	assertFloat(t, model.Metrics.TokensPredictedSecondsTotal, 0.25)
	assertFloat(t, model.Metrics.KVCacheUsageRatio, 0.125)
	assertFloat(t, model.Metrics.NBusySlotsPerDecode, 1)
	encoded, err := json.Marshal(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	text := string(encoded)
	if strings.Contains(text, telemetryPromptSecret) || strings.Contains(text, telemetryNextTokenSecret) || strings.Contains(text, telemetryAPIKey) {
		t.Fatalf("snapshot retained private text: %s", text)
	}
}

func TestScrapeEngineTelemetryFailClosedAndFailOpen(t *testing.T) {
	t.Parallel()
	t.Run("non_loopback", func(t *testing.T) {
		fake := newFakeTool(t)
		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []any{map[string]any{
				"id":          testModel,
				"state":       "loaded",
				"engine":      "llama.cpp",
				"base_url":    "http://10.255.255.1:9/v1",
				"slots_url":   "http://10.255.255.1:9/slots",
				"metrics_url": "http://10.255.255.1:9/metrics",
			}},
		})
		library := &Library{toolHandle: NewToolHandle(&fake.tool)}
		snapshot, err := library.ScrapeEngineTelemetry(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if len(snapshot.Models) != 1 || snapshot.Models[0].SlotsReason != "non_loopback" || snapshot.Models[0].MetricsReason != "non_loopback" || snapshot.Available {
			t.Fatalf("expected fail-closed non-loopback, got %+v", snapshot.Models)
		}
	})

	t.Run("not_supported", func(t *testing.T) {
		engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.NotFound(w, r)
		}))
		t.Cleanup(engine.Close)
		fake := newFakeTool(t)
		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []any{map[string]any{
				"id":          testModel,
				"state":       "loaded",
				"engine":      "llama.cpp",
				"base_url":    engine.URL + "/v1",
				"slots_url":   engine.URL + "/slots",
				"metrics_url": engine.URL + "/metrics",
			}},
		})
		snapshot, err := (&Library{toolHandle: NewToolHandle(&fake.tool)}).ScrapeEngineTelemetry(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		model := snapshot.Models[0]
		if model.SlotsAvailable || model.MetricsAvailable || model.SlotsReason != "not_supported" || model.MetricsReason != "not_supported" || snapshot.Available {
			t.Fatalf("expected fail-open 404, got %+v", model)
		}
	})

	t.Run("strata_and_mlx_not_exposed", func(t *testing.T) {
		var hits atomic.Int32
		engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			hits.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(engine.Close)
		fake := newFakeTool(t)
		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []any{
				map[string]any{
					"id": "strata-model:Q4", "state": "loaded", "engine": "strata",
					"base_url": engine.URL + "/v1", "slots_url": nil, "metrics_url": nil,
				},
				map[string]any{
					"id": "mlx-model:4bit", "state": "loaded", "engine": "mlx",
					"base_url": engine.URL + "/v1", "slots_url": nil, "metrics_url": nil,
				},
			},
		})
		snapshot, err := (&Library{toolHandle: NewToolHandle(&fake.tool)}).ScrapeEngineTelemetry(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if hits.Load() != 0 {
			t.Fatalf("non-llama engines were scraped, hits=%d", hits.Load())
		}
		if len(snapshot.Models) != 2 {
			t.Fatalf("expected 2 models, got %+v", snapshot.Models)
		}
		for _, model := range snapshot.Models {
			if model.SlotsReason != "not_exposed" || model.MetricsReason != "not_exposed" || model.SlotsAvailable || model.MetricsAvailable {
				t.Fatalf("expected fail-open not_exposed, got %+v", model)
			}
		}
	})
}

func TestScrapeEngineTelemetryLibraryFallbackDerivesLlama(t *testing.T) {
	t.Parallel()
	var slotsHits atomic.Int32
	var metricsHits atomic.Int32
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+telemetryAPIKey {
			t.Errorf("derived llama scrape missing bearer, got %q", r.Header.Get("Authorization"))
		}
		switch r.URL.Path {
		case "/slots":
			slotsHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"total_slots":1,"busy_slots":0,"idle_slots":1,"slots":[{"id":3,"is_processing":false,"n_ctx":1024,"prompt":"` + telemetryPromptSecret + `"}]}`))
		case "/metrics":
			metricsHits.Add(1)
			_, _ = w.Write([]byte("llamacpp:requests_processing 0\n"))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(engine.Close)

	fake := newFakeTool(t)
	deploy := t.TempDir()
	if err := os.WriteFile(filepath.Join(deploy, "api-key"), []byte(telemetryAPIKey), 0o600); err != nil {
		t.Fatal(err)
	}
	writeDiskModelRecord(t, fake.state, "qwen.json", makeDiskModelRecord(testModel, "loaded", testPiModel, engine.URL+"/v1", "Qwen3-4B-Q4_K_M", deploy))
	if err := os.WriteFile(filepath.Join(fake.state, runtimeIndexFilename), []byte(`{"schema":"localmodels.runtime-index/v99"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	snapshot, err := (&Library{toolHandle: NewToolHandle(&fake.tool)}).ScrapeEngineTelemetry(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if slotsHits.Load() != 1 || metricsHits.Load() != 1 {
		t.Fatalf("derived endpoints not scraped slots=%d metrics=%d", slotsHits.Load(), metricsHits.Load())
	}
	if len(snapshot.Models) != 1 || snapshot.Models[0].Basis != EngineTelemetryBasisDerivedLlama || !snapshot.Models[0].SlotsAvailable {
		t.Fatalf("unexpected derived snapshot: %+v", snapshot.Models)
	}
	encoded, err := json.Marshal(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(encoded), telemetryPromptSecret) {
		t.Fatal("derived slots scrape retained prompt text")
	}
	if snapshot.Models[0].Slots.TotalSlots != 1 || snapshot.Models[0].Slots.Slots[0].ID != 3 {
		t.Fatalf("wrapper slot totals not honored: %+v", snapshot.Models[0].Slots)
	}
}

func TestScrapeEngineTelemetryKeyFileSendsAuthWhenRequiredFlagIsFalse(t *testing.T) {
	t.Parallel()
	var auth atomic.Bool
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth.Store(r.Header.Get("Authorization") == "Bearer "+telemetryAPIKey)
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(engine.Close)
	fake := newFakeTool(t)
	keyFile := filepath.Join(t.TempDir(), "api-key")
	if err := os.WriteFile(keyFile, []byte(telemetryAPIKey), 0o600); err != nil {
		t.Fatal(err)
	}
	writeRuntimeIndex(t, fake.state, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{map[string]any{
			"id": testModel, "state": "loaded", "engine": "llama.cpp",
			"base_url": engine.URL + "/v1", "slots_url": engine.URL + "/slots", "metrics_url": engine.URL + "/metrics",
			"metrics_requires_auth": false, "api_key_file": keyFile,
		}},
	})
	_, err := (&Library{toolHandle: NewToolHandle(&fake.tool)}).ScrapeEngineTelemetry(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !auth.Load() {
		t.Fatal("expected bearer because a key file is configured")
	}
}

func TestScrapeEngineTelemetryHostMismatchAndInvalidSlots(t *testing.T) {
	t.Parallel()
	t.Run("host_mismatch", func(t *testing.T) {
		var hits atomic.Int32
		other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			hits.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(other.Close)
		engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(engine.Close)
		fake := newFakeTool(t)
		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []any{map[string]any{
				"id": testModel, "state": "loaded", "engine": "llama.cpp",
				"base_url": engine.URL + "/v1", "slots_url": other.URL + "/slots", "metrics_url": engine.URL + "/metrics",
			}},
		})
		snapshot, err := (&Library{toolHandle: NewToolHandle(&fake.tool)}).ScrapeEngineTelemetry(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if hits.Load() != 0 || snapshot.Models[0].SlotsReason != "host_mismatch" {
			t.Fatalf("hits=%d model=%+v", hits.Load(), snapshot.Models[0])
		}
	})

	t.Run("null_slots_are_not_available", func(t *testing.T) {
		engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/slots" {
				_, _ = w.Write([]byte("null"))
				return
			}
			_, _ = w.Write([]byte("llamacpp:requests_processing 1\n"))
		}))
		t.Cleanup(engine.Close)
		fake := newFakeTool(t)
		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []any{map[string]any{
				"id": testModel, "state": "loaded", "engine": "llama.cpp",
				"base_url": engine.URL + "/v1", "slots_url": engine.URL + "/slots", "metrics_url": engine.URL + "/metrics",
			}},
		})
		snapshot, err := (&Library{toolHandle: NewToolHandle(&fake.tool)}).ScrapeEngineTelemetry(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		model := snapshot.Models[0]
		if model.SlotsAvailable || model.SlotsReason != "parse_error" {
			t.Fatalf("null slots treated as available: %+v", model)
		}
	})

	t.Run("valid_index_ignores_stale_library_record", func(t *testing.T) {
		var hits atomic.Int32
		stale := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			hits.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(stale.Close)
		fake := newFakeTool(t)
		writeRuntimeIndex(t, fake.state, map[string]any{
			"schema": runtimeIndexSchemaV1,
			"models": []any{},
		})
		writeDiskModelRecord(t, fake.state, "stale.json", makeDiskModelRecord(testModel, "loaded", testPiModel, stale.URL+"/v1", "Qwen3-4B-Q4_K_M", t.TempDir()))
		snapshot, err := (&Library{toolHandle: NewToolHandle(&fake.tool)}).ScrapeEngineTelemetry(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if hits.Load() != 0 || len(snapshot.Models) != 0 {
			t.Fatalf("stale library record scraped hits=%d models=%d", hits.Load(), len(snapshot.Models))
		}
	})
}

func assertFloat(t *testing.T, got *float64, want float64) {
	t.Helper()
	if got == nil || *got != want {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestEngineNormalizationDistinguishesOMLXFromMLX(t *testing.T) {
	t.Parallel()
	cases := []struct {
		raw  string
		want string
	}{
		{"omlx", EngineOMLX},
		{"oMLX", EngineOMLX},
		{"o-mlx", EngineOMLX},
		{"omlx-server", EngineOMLX},
		{"mlx", EngineMLX},
		{"mlx-lm", EngineMLX},
		{"strata", "strata"},
		{"strata-poly", "polystrata"},
		{"", "llama.cpp"},
	}
	for _, tc := range cases {
		if got := normalizeEngineName(tc.raw); got != tc.want {
			t.Errorf("normalizeEngineName(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}

	planCases := []struct {
		name    string
		plan    string
		runtime string
		want    string
	}{
		{"omlx binary", `{"binary":"/opt/homebrew/bin/omlx","build":"omlx-0.2.3"}`, "", EngineOMLX},
		{"omlx binary only", `{"binary":"/usr/local/bin/omlx"}`, "", EngineOMLX},
		{"omlx runtime", `{"runtime":"oMLX"}`, "", EngineOMLX},
		{"omlx string", `"omlx"`, "", EngineOMLX},
		{"mlx binary", `{"binary":"/usr/bin/mlx_lm.server","build":"mlx-0.25"}`, "", EngineMLX},
		{"mlx launch fallback", `null`, "mlx-lm", EngineMLX},
		{"omlx launch fallback", `null`, "omlx", EngineOMLX},
	}
	for _, tc := range planCases {
		if got := engineFromPlan(json.RawMessage(tc.plan), tc.runtime); got != tc.want {
			t.Errorf("engineFromPlan(%s) = %q, want %q", tc.name, got, tc.want)
		}
	}
}

func TestScrapeEngineTelemetryOMLXRuntimeIndexDerivesAdminEndpointsAndStripsSecrets(t *testing.T) {
	t.Parallel()
	var activityHits, statsHits, cacheOffHits atomic.Int32
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(OMLXCacheStoreHeader) == OMLXCacheStoreOff {
			cacheOffHits.Add(1)
		}
		if r.Header.Get("Authorization") != "Bearer "+telemetryAPIKey {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/admin/api/activity":
			activityHits.Add(1)
			_, _ = w.Write([]byte(`{
				"waiting": 1,
				"prefilling": 0,
				"generating": 1,
				"active_requests": 2,
				"completed_requests": 9,
				"total_generated_tokens": 512,
				"prompt": "` + telemetryPromptSecret + `"
			}`))
		case "/admin/api/stats":
			statsHits.Add(1)
			_, _ = w.Write([]byte(`{
				"cache_efficiency": 92.5,
				"avg_prefill_tps": 1240.5,
				"avg_generation_tps": 61.2,
				"loaded_models": 1,
				"api_key": "` + telemetryAPIKey + `",
				"debug_completion": "` + telemetryNextTokenSecret + `"
			}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(engine.Close)

	fake := newFakeTool(t)
	keyFile := filepath.Join(t.TempDir(), "omlx-api-key")
	if err := os.WriteFile(keyFile, []byte(telemetryAPIKey+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	writeRuntimeIndex(t, fake.state, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{
				"id":           "qwen35-9b:oq4e",
				"state":        "loaded",
				"pool":         "unified",
				"engine":       "oMLX",
				"base_url":     engine.URL + "/v1",
				"slots_url":    nil,
				"metrics_url":  nil,
				"api_key_file": keyFile,
			},
		},
	})
	library := &Library{toolHandle: NewToolHandle(&fake.tool), hostTotalMemoryBytes: 24 << 30}
	snapshot, err := library.ScrapeEngineTelemetry(context.Background())
	if err != nil {
		t.Fatalf("ScrapeEngineTelemetry: %v", err)
	}
	if calls := recordedCalls(fake); len(calls) != 0 {
		t.Fatalf("expected 0 Python calls, got %v", calls)
	}
	if activityHits.Load() != 1 || statsHits.Load() != 1 || cacheOffHits.Load() != 2 {
		t.Fatalf("hits activity=%d stats=%d cacheOff=%d", activityHits.Load(), statsHits.Load(), cacheOffHits.Load())
	}
	if !snapshot.Available || len(snapshot.Models) != 1 {
		t.Fatalf("unexpected snapshot: %+v", snapshot)
	}
	model := snapshot.Models[0]
	if model.Engine != EngineOMLX || model.Basis != EngineTelemetryBasisDerivedOMLX || !model.SlotsAvailable || !model.MetricsAvailable {
		t.Fatalf("unexpected oMLX model telemetry: %+v", model)
	}
	if model.Slots == nil || model.Slots.BusySlots != 1 || model.Slots.TotalSlots < 2 {
		t.Fatalf("unexpected oMLX slots: %+v", model.Slots)
	}
	if model.Metrics == nil || model.Metrics.CacheEfficiency == nil || *model.Metrics.CacheEfficiency < 0.92 ||
		model.Metrics.AvgGenerationTPS == nil || *model.Metrics.AvgGenerationTPS != 61.2 {
		t.Fatalf("unexpected oMLX metrics: %+v", model.Metrics)
	}
	assertFloat(t, model.Metrics.RequestsProcessing, 1)
	assertFloat(t, model.Metrics.RequestsDeferred, 1)
	assertFloat(t, model.Metrics.TokensPredictedTotal, 512)
	if snapshot.OMLX == nil || !snapshot.OMLX.Healthy || !snapshot.OMLX.Running {
		t.Fatalf("expected top-level OMLX summary healthy, got %+v", snapshot.OMLX)
	}
	if snapshot.HostMemory == nil || snapshot.HostMemory.SafeRedlineBytes != UnifiedMemory24GiBSafeRedlineBytes ||
		!snapshot.HostMemory.Constrained24GB || snapshot.HostMemory.OMLXMemoryGuardGB != OMLXDefault24GBMemoryGuardGB {
		t.Fatalf("unexpected 24GB host memory metadata: %+v", snapshot.HostMemory)
	}
	encoded, err := json.Marshal(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	text := string(encoded)
	if strings.Contains(text, telemetryPromptSecret) || strings.Contains(text, telemetryNextTokenSecret) || strings.Contains(text, telemetryAPIKey) {
		t.Fatalf("snapshot retained private text: %s", text)
	}
}

func TestScrapeEngineTelemetryDecoupledOMLXBackendAnd24GBMemoryMetadata(t *testing.T) {
	t.Parallel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(OMLXCacheStoreHeader) != OMLXCacheStoreOff {
			t.Errorf("missing %s: off on %s", OMLXCacheStoreHeader, r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/v1/models":
			_, _ = w.Write([]byte(`{"data":[
				{"id":"mlx-community/Qwen3.5-9B-oQ4e","context_length":65536,"quantization":"oQ4e","memory_bytes":6200000000}
			]}`))
		case "/admin/api/activity":
			_, _ = w.Write([]byte(`{"waiting":0,"prefilling":0,"generating":1,"active_requests":1,"completed_requests":7,"total_generated_tokens":900}`))
		case "/admin/api/stats":
			_, _ = w.Write([]byte(`{"cache_efficiency":0.89,"avg_prefill_tps":1150.0,"avg_generation_tps":57.8,"loaded_models":1}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)

	backend, err := NewOMLXBackend(OMLXConfig{
		BaseURL:          server.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })

	// Tool is nil (decoupled from closed-source localmodels kit).
	library := New(Options{
		Tool:                 nil,
		Backends:             []LocalModelBackend{backend},
		HostTotalMemoryBytes: 24 << 30,
	})
	t.Cleanup(library.Close)

	snapshot, err := library.ScrapeEngineTelemetry(context.Background())
	if err != nil {
		t.Fatalf("ScrapeEngineTelemetry: %v", err)
	}
	if !snapshot.Available || len(snapshot.Models) != 1 {
		t.Fatalf("unexpected decoupled oMLX telemetry snapshot: %+v", snapshot)
	}
	model := snapshot.Models[0]
	if model.Engine != EngineOMLX || model.Basis != EngineTelemetryBasisOMLXBackend || !model.SlotsAvailable || !model.MetricsAvailable {
		t.Fatalf("unexpected model: %+v", model)
	}
	if model.OMLX == nil || model.OMLX.ServedModel != "mlx-community/Qwen3.5-9B-oQ4e" || model.OMLX.MemoryBytes != 6_200_000_000 {
		t.Fatalf("unexpected oMLX model metadata: %+v", model.OMLX)
	}
	if snapshot.OMLX == nil || !snapshot.OMLX.Healthy || snapshot.OMLX.LoadedModelCount != 1 || snapshot.OMLX.LoadedModelBytes != 6_200_000_000 {
		t.Fatalf("unexpected top-level OMLX summary: %+v", snapshot.OMLX)
	}
	hm := snapshot.HostMemory
	if hm == nil || hm.TotalBytes != 24<<30 || hm.SafeCeilingBytes != UnifiedMemory24GiBSafeCeilingBytes ||
		hm.SafeRedlineBytes != UnifiedMemory24GiBSafeRedlineBytes || hm.LoadedModelBytes != 6_200_000_000 ||
		hm.AvailableEstimateBytes != UnifiedMemory24GiBSafeRedlineBytes-6_200_000_000 ||
		hm.OMLXMemoryGuardMode != OMLXDefaultMemoryGuardMode || hm.OMLXMemoryGuardGB != 15 || hm.OMLXMaxConcurrency != 2 {
		t.Fatalf("unexpected 24GB host memory metadata: %+v", hm)
	}
}

func TestProbeOMLXEngineTelemetryFastFailAndSecurityBoundaries(t *testing.T) {
	t.Parallel()
	t.Run("unreachable_fast_fail", func(t *testing.T) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		addr := ln.Addr().String()
		_ = ln.Close()

		start := time.Now()
		status, models := ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{
			BaseURL:          "http://" + addr,
			TotalMemoryBytes: 24 << 30,
		})
		if elapsed := time.Since(start); elapsed > 2*time.Second {
			t.Fatalf("unreachable oMLX probe blocked too long: %v", elapsed)
		}
		if status.Running || status.Healthy || status.Reason != OMLXHealthReasonUnreachable || len(models) != 0 {
			t.Fatalf("unexpected unreachable status: %+v models=%+v", status, models)
		}
	})

	t.Run("rejects_non_loopback", func(t *testing.T) {
		status, models := ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{
			BaseURL: "http://192.168.1.25:8000",
		})
		if status.Running || status.Healthy || status.Reason != OMLXHealthReasonInvalidEndpoint || len(models) != 0 {
			t.Fatalf("unexpected non-loopback status: %+v", status)
		}
	})

	t.Run("refuses_redirect", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "http://169.254.169.254/latest/meta-data", http.StatusTemporaryRedirect)
		}))
		t.Cleanup(srv.Close)

		status, models := ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{BaseURL: srv.URL})
		if status.Healthy || len(models) != 0 {
			t.Fatalf("redirect should not be healthy: %+v", status)
		}
	})

	t.Run("wall_clock_long_generation_is_not_stalled", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/health":
				w.WriteHeader(http.StatusOK)
			case "/v1/models":
				_, _ = w.Write([]byte(`{"data":[{"id":"Qwen3.5-9B-oQ4e"}]}`))
			case "/admin/api/activity":
				_, _ = w.Write([]byte(`{"active_requests":1,"generating":1,"oldest_active_seconds":75}`))
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(srv.Close)

		status, models := ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{BaseURL: srv.URL})
		if !status.Healthy || status.Stalled || status.Reason != OMLXHealthReasonOK {
			t.Fatalf("wall-clock oldest_active_seconds=75 without last_activity_age_seconds must stay healthy, got %+v", status)
		}
		if status.Activity == nil || status.Activity.OldestActiveSeconds != 75 || status.Activity.LastActivityAgeSeconds != nil {
			t.Fatalf("expected OldestActiveSeconds=75 and nil LastActivityAgeSeconds, got %+v", status.Activity)
		}
		if len(models) != 1 {
			t.Fatalf("expected 1 model, got %+v", models)
		}
	})

	t.Run("oversized_and_stalled_activity", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/health":
				w.WriteHeader(http.StatusOK)
			case "/v1/models":
				_, _ = w.Write([]byte(`{"data":[{"id":"Qwen3.5-9B-oQ4e"}]}`))
			case "/admin/api/activity":
				_, _ = w.Write([]byte(`{"active_requests":1,"generating":1,"oldest_active_seconds":95,"last_activity_age_seconds":65}`))
			case "/admin/api/stats":
				_, _ = w.Write(make([]byte, maxEngineTelemetryBody+16))
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(srv.Close)

		status, models := ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{BaseURL: srv.URL})
		if status.Healthy || !status.Stalled || status.Reason != OMLXHealthReasonActivityStalled {
			t.Fatalf("expected stalled detection from explicit last_activity_age_seconds=65, got %+v", status)
		}
		if status.Activity == nil || status.Activity.OldestActiveSeconds != 95 || status.Activity.LastActivityAgeSeconds == nil || *status.Activity.LastActivityAgeSeconds != 65 {
			t.Fatalf("unexpected activity snapshot: %+v", status.Activity)
		}
		if len(models) != 1 || models[0].MetricsAvailable || models[0].MetricsReason != "response_too_large" {
			t.Fatalf("expected oversized stats rejected, got %+v", models)
		}
	})

	t.Run("nested_executing_idle_age_vs_waiting_queue_and_sanitization", func(t *testing.T) {
		var activityBody string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/health":
				w.WriteHeader(http.StatusOK)
			case "/v1/models":
				_, _ = w.Write([]byte(`{"data":[{"id":"Qwen3.5-9B-oQ4e"}]}`))
			case "/admin/api/activity":
				_, _ = w.Write([]byte(activityBody))
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(srv.Close)

		// Healthy generating request with a long-queued waiting request must stay healthy.
		activityBody = `{
			"active_models": {
				"models": [{
					"id": "Qwen3.5-9B-oQ4e",
					"active_requests": 2,
					"waiting_requests": 1,
					"generating": [{"elapsed_seconds": 120.0, "last_activity_age_seconds": 0.5}],
					"waiting": [{"elapsed_seconds": 95.0, "last_activity_age_seconds": 95.0}]
				}]
			}
		}`
		status, _ := ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{BaseURL: srv.URL})
		if !status.Healthy || status.Stalled || status.Reason != OMLXHealthReasonOK {
			t.Fatalf("waiting queue idle age must not stall healthy generating request, got %+v", status)
		}
		if status.Activity == nil || status.Activity.LastActivityAgeSeconds == nil || *status.Activity.LastActivityAgeSeconds != 0.5 {
			t.Fatalf("expected executing LastActivityAgeSeconds=0.5, got %+v", status.Activity)
		}

		// Explicit stall on an executing request triggers Stalled=true, Healthy=false.
		activityBody = `{
			"active_models": {
				"models": [{
					"id": "Qwen3.5-9B-oQ4e",
					"active_requests": 1,
					"generating": [{"elapsed_seconds": 120.0, "last_activity_age_seconds": 65.0}]
				}]
			}
		}`
		status, _ = ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{BaseURL: srv.URL})
		if status.Healthy || !status.Stalled || status.Reason != OMLXHealthReasonActivityStalled {
			t.Fatalf("expected stalled detection on executing request idle age=65, got %+v", status)
		}

		// Negative idle age is safely ignored and never triggers false stall.
		activityBody = `{"active_requests":1,"generating":1,"oldest_active_seconds":120,"last_activity_age_seconds":-10}`
		status, _ = ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{BaseURL: srv.URL})
		if !status.Healthy || status.Stalled || status.Reason != OMLXHealthReasonOK {
			t.Fatalf("negative idle age must be ignored, got %+v", status)
		}

		// Huge finite idle age clamps cleanly without overflow and reports stalled.
		activityBody = `{"active_requests":1,"generating":1,"last_activity_age_seconds":1e30}`
		status, _ = ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{BaseURL: srv.URL})
		if status.Healthy || !status.Stalled || status.Reason != OMLXHealthReasonActivityStalled {
			t.Fatalf("huge finite idle age must report stalled without overflow, got %+v", status)
		}

		// Custom StallTimeout is respected.
		activityBody = `{"active_requests":1,"generating":1,"last_activity_age_seconds":35}`
		status, _ = ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{BaseURL: srv.URL, StallTimeout: 30 * time.Second})
		if status.Healthy || !status.Stalled || status.Reason != OMLXHealthReasonActivityStalled {
			t.Fatalf("expected custom 30s StallTimeout to flag 35s idle age, got %+v", status)
		}
	})

	t.Run("retrieval_models_measured_partial_unloaded_and_legacy", func(t *testing.T) {
		var statusBody string
		var serveStatusEndpoint bool
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/health":
				w.WriteHeader(http.StatusOK)
			case "/v1/models/status":
				if !serveStatusEndpoint {
					http.NotFound(w, r)
					return
				}
				_, _ = w.Write([]byte(statusBody))
			case "/v1/models":
				_, _ = w.Write([]byte(`{"data":[{"id":"qwen3-embedding-0.6b","model_type":"embedding"}]}`))
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(srv.Close)

		// 1. All retrieval models unloaded on /v1/models/status -> known 0 bytes measured.
		serveStatusEndpoint = true
		statusBody = `{"models":[
			{"id":"qwen3-embedding-0.6b","model_type":"embedding","loaded":false,"estimated_size":750000000},
			{"id":"qwen3-reranker-0.6b","model_type":"reranker","loaded":false,"estimated_size":645864371}
		]}`
		st, _ := ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{BaseURL: srv.URL})
		if !st.RetrievalTelemetryKnown || st.LoadedRetrievalBytes != 0 || !st.LoadedRetrievalMeasured || len(st.LoadedRetrievalModels) != 0 {
			t.Fatalf("expected known measured 0 retrieval bytes when unloaded, got %+v", st)
		}

		// 2. Partial measured resident (only embedding loaded with actual_size).
		statusBody = `{"models":[
			{"id":"qwen3-embedding-0.6b","model_type":"embedding","loaded":true,"actual_size":750000000},
			{"id":"qwen3-reranker-0.6b","model_type":"reranker","loaded":false,"estimated_size":645864371}
		]}`
		st, _ = ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{BaseURL: srv.URL})
		if !st.RetrievalTelemetryKnown || st.LoadedRetrievalBytes != 750_000_000 || !st.LoadedRetrievalMeasured || len(st.LoadedRetrievalModels) != 1 || st.LoadedRetrievalModels[0] != "qwen3-embedding-0.6b" {
			t.Fatalf("expected partial measured 750MB embedding, got %+v", st)
		}

		// 3. Loaded with only estimated_size (no actual_size/memory_bytes) -> LoadedRetrievalMeasured=false.
		statusBody = `{"models":[
			{"id":"qwen3-embedding-0.6b","model_type":"embedding","loaded":true,"estimated_size":750000000}
		]}`
		st, _ = ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{BaseURL: srv.URL})
		if !st.RetrievalTelemetryKnown || st.LoadedRetrievalBytes != 750_000_000 || st.LoadedRetrievalMeasured {
			t.Fatalf("expected estimated (not measured) 750MB embedding, got %+v", st)
		}

		// 4. Legacy /v1/models without /v1/models/status -> RetrievalTelemetryKnown=false.
		serveStatusEndpoint = false
		st, _ = ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{BaseURL: srv.URL})
		if st.RetrievalTelemetryKnown || st.LoadedRetrievalBytes != 0 {
			t.Fatalf("expected RetrievalTelemetryKnown=false on legacy /v1/models, got %+v", st)
		}

		// 5. Loaded retrieval model with no size fields -> unavailable (NOT measured 0 B),
		// while retaining the known loaded model ID.
		serveStatusEndpoint = true
		statusBody = `{"models":[{"id":"e","model_type":"embedding","loaded":true}]}`
		st, _ = ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{BaseURL: srv.URL})
		if st.RetrievalTelemetryKnown || st.LoadedRetrievalBytes != 0 || st.LoadedRetrievalMeasured {
			t.Fatalf("expected unavailable retrieval telemetry when loaded model omits size, got %+v", st)
		}
		if len(st.LoadedRetrievalModels) != 1 || st.LoadedRetrievalModels[0] != "e" {
			t.Fatalf("expected loaded model ID 'e' retained on missing size, got %+v", st.LoadedRetrievalModels)
		}

		// 6. Missing loaded field on /v1/models/status -> unavailable (NOT measured 0 B).
		statusBody = `{"models":[{"id":"qwen3-embedding-0.6b","model_type":"embedding","memory_bytes":750000000}]}`
		st, _ = ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{BaseURL: srv.URL})
		if st.RetrievalTelemetryKnown || st.LoadedRetrievalMeasured {
			t.Fatalf("expected unavailable when loaded state field is missing, got %+v", st)
		}

		// 7. resident_estimated_size + memory_bytes -> prefers measured memory_bytes (750MB measured).
		statusBody = `{"models":[{"id":"qwen3-embedding-0.6b","model_type":"embedding","loaded":true,"resident_estimated_size":555000000,"memory_bytes":750000000}]}`
		st, _ = ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{BaseURL: srv.URL})
		if !st.RetrievalTelemetryKnown || st.LoadedRetrievalBytes != 750_000_000 || !st.LoadedRetrievalMeasured {
			t.Fatalf("expected measured 750MB over resident_estimated_size, got %+v", st)
		}

		// 8. Only resident_estimated_size -> preserves estimated provenance (NEVER measured).
		statusBody = `{"models":[{"id":"qwen3-embedding-0.6b","model_type":"embedding","loaded":true,"resident_estimated_size":555000000}]}`
		st, _ = ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{BaseURL: srv.URL})
		if !st.RetrievalTelemetryKnown || st.LoadedRetrievalBytes != 555_000_000 || st.LoadedRetrievalMeasured {
			t.Fatalf("expected estimated 555MB (not measured), got %+v", st)
		}
	})

	t.Run("health_timeout_is_not_treated_as_confirmed_stopped", func(t *testing.T) {
		release := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/health" {
				select {
				case <-release:
				case <-r.Context().Done():
				}
				return
			}
			http.NotFound(w, r)
		}))
		t.Cleanup(func() {
			close(release)
			srv.Close()
		})

		ctx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
		defer cancel()
		st, _ := ProbeOMLXEngineTelemetry(ctx, OMLXConfig{BaseURL: srv.URL})
		if st.Healthy || st.RetrievalTelemetryKnown || st.Reason != "timeout" || !st.Running {
			t.Fatalf("expected timeout status (not confirmed stopped), got %+v", st)
		}
	})

	t.Run("truncated_health_eof_never_becomes_confirmed_stopped", func(t *testing.T) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("listen: %v", err)
		}
		t.Cleanup(func() { _ = ln.Close() })
		go func() {
			for {
				conn, acceptErr := ln.Accept()
				if acceptErr != nil {
					return
				}
				go func(c net.Conn) {
					defer c.Close()
					buf := make([]byte, 1024)
					_, _ = c.Read(buf)
					_, _ = c.Write([]byte("HTTP/1.1 200 OK\r\nContent-Length: 128\r\nConnection: close\r\n\r\n{"))
				}(conn)
			}
		}()

		st, _ := ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{BaseURL: "http://" + ln.Addr().String()})
		if st.Healthy || st.RetrievalTelemetryKnown || st.Reason == OMLXHealthReasonUnreachable || !st.Running {
			t.Fatalf("expected truncated /health EOF to stay unavailable (not confirmed stopped), got %+v", st)
		}
		if st.Reason != "read_error" {
			t.Fatalf("expected reason=read_error for truncated /health body, got %q", st.Reason)
		}
	})

	t.Run("unnamed_loaded_retrieval_row_forces_unavailable_and_retains_valid_ids", func(t *testing.T) {
		var statusBody string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/health":
				w.WriteHeader(http.StatusOK)
			case "/v1/models/status":
				_, _ = w.Write([]byte(statusBody))
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(srv.Close)

		// Single unnamed loaded embedding row -> must NOT collapse to measured 0.
		statusBody = `{"models":[{"model_type":"embedding","loaded":true,"memory_bytes":750000000}]}`
		st, _ := ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{BaseURL: srv.URL})
		if st.RetrievalTelemetryKnown || st.LoadedRetrievalBytes != 0 || st.LoadedRetrievalMeasured {
			t.Fatalf("expected unnamed loaded embedding row to force unavailable (not measured 0), got %+v", st)
		}

		// Unnamed active row alongside valid loaded reranker -> unavailable, while retaining valid model ID.
		statusBody = `{"models":[
			{"model_type":"embedding","loaded":true,"memory_bytes":750000000},
			{"id":"qwen3-reranker-0.6b","model_type":"reranker","loaded":true,"memory_bytes":645864371}
		]}`
		st, _ = ProbeOMLXEngineTelemetry(context.Background(), OMLXConfig{BaseURL: srv.URL})
		if st.RetrievalTelemetryKnown || st.LoadedRetrievalBytes != 0 {
			t.Fatalf("expected mixed unnamed + valid rows to force unavailable, got %+v", st)
		}
		if len(st.LoadedRetrievalModels) != 1 || st.LoadedRetrievalModels[0] != "qwen3-reranker-0.6b" {
			t.Fatalf("expected valid loaded retrieval model ID to be retained, got %+v", st.LoadedRetrievalModels)
		}
	})
}

func TestOMLXEngineTelemetryAggregateAndSelectedStallTimeout(t *testing.T) {
	t.Run("aggregate_honors_custom_and_default_stall_timeout", func(t *testing.T) {
		makeModels := func(idleAge float64) []EngineModelTelemetry {
			return []EngineModelTelemetry{{
				ID:             "qwen35-9b:oq4e",
				Engine:         EngineOMLX,
				BaseURL:        "http://127.0.0.1:8000",
				SlotsAvailable: true,
				OMLX: &EngineOMLXModelTelemetry{
					Activity: &OMLXActivitySnapshot{
						ActiveRequests:         1,
						GeneratingRequests:     1,
						OldestActiveSeconds:    90,
						LastActivityAgeSeconds: floatPtr(idleAge),
					},
				},
			}}
		}

		// Custom 30s StallTimeout flags 35s idle age as stalled.
		st30 := aggregateOMLXRuntimeStatus(nil, makeModels(35), 30*time.Second)
		if st30 == nil || st30.Healthy || !st30.Stalled || st30.Reason != OMLXHealthReasonActivityStalled {
			t.Fatalf("custom 30s timeout with 35s idle age = %+v, want stalled", st30)
		}

		// Custom 120s StallTimeout keeps 75s idle age healthy.
		st120 := aggregateOMLXRuntimeStatus(nil, makeModels(75), 120*time.Second)
		if st120 == nil || !st120.Healthy || st120.Stalled || st120.Reason != OMLXHealthReasonOK {
			t.Fatalf("custom 120s timeout with 75s idle age = %+v, want healthy", st120)
		}

		// Non-positive StallTimeout falls back to defaultOMLXStallTimeout (60s).
		stDefaultOK := aggregateOMLXRuntimeStatus(nil, makeModels(35), 0)
		if stDefaultOK == nil || !stDefaultOK.Healthy || stDefaultOK.Stalled || stDefaultOK.Reason != OMLXHealthReasonOK {
			t.Fatalf("default timeout with 35s idle age = %+v, want healthy", stDefaultOK)
		}
		stDefaultStalled := aggregateOMLXRuntimeStatus(nil, makeModels(65), 0)
		if stDefaultStalled == nil || stDefaultStalled.Healthy || !stDefaultStalled.Stalled || stDefaultStalled.Reason != OMLXHealthReasonActivityStalled {
			t.Fatalf("default timeout with 65s idle age = %+v, want stalled", stDefaultStalled)
		}
	})

	t.Run("scrape_with_selected_omlx_honors_custom_stall_timeout", func(t *testing.T) {
		var idleAge atomic.Int64
		idleAge.Store(35)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/health":
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case "/v1/models":
				_, _ = w.Write([]byte(`{"data":[{"id":"mlx-community/Qwen3.5-9B-oQ4e"}]}`))
			case "/admin/api/activity":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"active_requests":           1,
					"generating":                1,
					"oldest_active_seconds":     90,
					"last_activity_age_seconds": float64(idleAge.Load()),
				})
			default:
				http.NotFound(w, r)
			}
		}))
		t.Cleanup(srv.Close)

		shortBackend, err := NewOMLXBackend(OMLXConfig{
			BaseURL:      srv.URL,
			StallTimeout: 30 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend short: %v", err)
		}
		t.Cleanup(func() { _ = shortBackend.Close(context.Background()) })

		longBackend, err := NewOMLXBackend(OMLXConfig{
			BaseURL:      srv.URL,
			StallTimeout: 120 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend long: %v", err)
		}
		t.Cleanup(func() { _ = longBackend.Close(context.Background()) })

		lib := New(Options{Tool: nil})
		t.Cleanup(lib.Close)

		// 35s idle age stalls under 30s custom StallTimeout.
		snapShort, err := lib.ScrapeEngineTelemetryWithSelectedOMLX(context.Background(), shortBackend)
		if err != nil {
			t.Fatalf("ScrapeEngineTelemetryWithSelectedOMLX short: %v", err)
		}
		if snapShort.OMLX == nil || snapShort.OMLX.Healthy || !snapShort.OMLX.Stalled || snapShort.OMLX.Reason != OMLXHealthReasonActivityStalled {
			t.Fatalf("selected 30s StallTimeout with 35s idle age = %+v, want stalled", snapShort.OMLX)
		}

		// 75s idle age remains healthy under 120s custom StallTimeout.
		idleAge.Store(75)
		snapLong, err := lib.ScrapeEngineTelemetryWithSelectedOMLX(context.Background(), longBackend)
		if err != nil {
			t.Fatalf("ScrapeEngineTelemetryWithSelectedOMLX long: %v", err)
		}
		if snapLong.OMLX == nil || !snapLong.OMLX.Healthy || snapLong.OMLX.Stalled || snapLong.OMLX.Reason != OMLXHealthReasonOK {
			t.Fatalf("selected 120s StallTimeout with 75s idle age = %+v, want healthy", snapLong.OMLX)
		}
	})
}
