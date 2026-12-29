package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"math"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestOMLXWave2HFRecommendationsAndMoEOffloadFit(t *testing.T) {
	var gotAuth string
	var gotCacheOff string
	var gotMoEPath string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotCacheOff = r.Header.Get(OMLXCacheStoreHeader)
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/admin/api/hf/recommendations":
			_, _ = w.Write([]byte(`{
				"chip_generation": "M4 Pro",
				"total_memory_gb": 24,
				"memory_bandwidth_gbps": 273.0,
				"metal_budget_gb": 15.5,
				"hardware_tier": "24gb_unified",
				"recommendations": [
					{
						"id": "mlx-community/Qwen3-14B-oQe",
						"name": "Qwen3 14B (oQe)",
						"category": "coding",
						"quantization": "oQe",
						"estimated_tok_s": 38.4,
						"estimated_memory_gb": 9.8,
						"estimated_disk_gb": 8.6,
						"fit_tier": "optimal",
						"moe_offload_supported": false,
						"selected_files": ["config.json", "model-00001-of-00002.safetensors"],
						"reason": "Fits comfortably within 24 GB Metal budget"
					},
					{
						"id": "mlx-community/Qwen3-30B-A3B-oQh",
						"name": "Qwen3 30B A3B (oQh)",
						"category": "reasoning",
						"quantization": "oQh",
						"estimated_tok_s": 52.1,
						"estimated_memory_gb": 14.2,
						"estimated_disk_gb": 16.5,
						"fit_tier": "moe_offload",
						"moe_offload_supported": true,
						"selected_files": ["../evil.bin", "config.json"]
					}
				]
			}`))
		case "/admin/api/models/qwen3-30b-a3b:4bit/moe-offload-fit":
			gotMoEPath = r.URL.Path
			_, _ = w.Write([]byte(`{
				"model_id": "qwen3-30b-a3b:4bit",
				"is_moe": true,
				"fits_in_memory": false,
				"ssd_offload_feasible": true,
				"offload_recommended": true,
				"expert_resident_ratio": 0.42,
				"active_memory_gb": 3.4,
				"total_model_size_gb": 18.2,
				"resident_memory_gb": 9.5,
				"offloaded_memory_gb": 8.7,
				"available_memory_gb": 15.5,
				"estimated_decode_tok_s": 28.5,
				"recommended_cache_size_gb": 32.0,
				"summary": "MoE SSD streaming feasible with 42% resident experts"
			}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	recs, err := FetchOMLXHFRecommendations(context.Background(), srv.URL, "secret-token", srv.Client(), 2*time.Second)
	if err != nil {
		t.Fatalf("FetchOMLXHFRecommendations: %v", err)
	}
	if !recs.Supported || recs.ChipGeneration != "M4 Pro" || recs.MetalBudgetGB != 15.5 || recs.MemoryBandwidthGBps != 273 {
		t.Fatalf("unexpected recommendations metadata: %+v", recs)
	}
	if gotAuth != "Bearer secret-token" || gotCacheOff != OMLXCacheStoreOff {
		t.Fatalf("auth=%q cacheHeader=%q", gotAuth, gotCacheOff)
	}
	if len(recs.Recommendations) != 2 {
		t.Fatalf("recommendations len=%d, want 2", len(recs.Recommendations))
	}
	if recs.Recommendations[0].Quantization != "oQe" || len(recs.Recommendations[0].SelectedFiles) != 2 {
		t.Fatalf("unexpected first recommendation: %+v", recs.Recommendations[0])
	}
	// Traversal entry in upstream selected_files must be dropped fail-closed.
	if len(recs.Recommendations[1].SelectedFiles) != 0 || recs.Recommendations[1].Quantization != "oQh" || !recs.Recommendations[1].MoEOffloadSupported {
		t.Fatalf("unexpected second recommendation: %+v", recs.Recommendations[1])
	}

	fit, err := FetchOMLXMoEOffloadFit(context.Background(), srv.URL, "secret-token", "qwen3-30b-a3b:4bit", srv.Client(), 2*time.Second)
	if err != nil {
		t.Fatalf("FetchOMLXMoEOffloadFit: %v", err)
	}
	if gotMoEPath != "/admin/api/models/qwen3-30b-a3b:4bit/moe-offload-fit" {
		t.Fatalf("gotMoEPath=%q", gotMoEPath)
	}
	if !fit.Supported || !fit.IsMoE || !fit.SSDOffloadFeasible || !fit.OffloadRecommended || fit.ExpertResidentRatio != 0.42 || fit.ResidentMemoryGB != 9.5 {
		t.Fatalf("unexpected MoE offload fit: %+v", fit)
	}
}

func TestOMLXWave2GracefulDegradationAcrossOlderVersionsAndPlatforms(t *testing.T) {
	for _, code := range []int{http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusUnprocessableEntity, http.StatusNotImplemented} {
		t.Run("status_"+http.StatusText(code), func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(code)
				_, _ = w.Write([]byte(`{"detail":"not supported"}`))
			}))
			t.Cleanup(srv.Close)

			recs, err := FetchOMLXHFRecommendations(context.Background(), srv.URL, "", srv.Client(), 2*time.Second)
			if err != nil || recs.Supported || recs.Reason != OMLXDegradeReasonEndpointUnsupported {
				t.Fatalf("recs(%d) = %+v err=%v", code, recs, err)
			}

			fit, err := FetchOMLXMoEOffloadFit(context.Background(), srv.URL, "", "qwen3-8b:4bit", srv.Client(), 2*time.Second)
			if err != nil || fit.Supported || fit.Reason != OMLXDegradeReasonEndpointUnsupported {
				t.Fatalf("fit(%d) = %+v err=%v", code, fit, err)
			}

			probe, err := ProbeOMLXCache(context.Background(), srv.URL, "", OMLXCacheProbeRequest{Prompt: "hello"}, srv.Client(), 2*time.Second)
			if err != nil || probe.Supported || probe.Reason != OMLXDegradeReasonEndpointUnsupported {
				t.Fatalf("probe(%d) = %+v err=%v", code, probe, err)
			}

			cleared, err := ClearOMLXHotCache(context.Background(), srv.URL, "", true, srv.Client(), 2*time.Second)
			if err != nil || cleared.Supported || cleared.Cleared || cleared.Reason != OMLXDegradeReasonEndpointUnsupported {
				t.Fatalf("hotClear(%d) = %+v err=%v", code, cleared, err)
			}
			ssdCleared, err := ClearOMLXSSDCache(context.Background(), srv.URL, "", true, srv.Client(), 2*time.Second)
			if err != nil || ssdCleared.Supported || ssdCleared.Cleared || ssdCleared.Reason != OMLXDegradeReasonEndpointUnsupported {
				t.Fatalf("ssdClear(%d) = %+v err=%v", code, ssdCleared, err)
			}
		})
	}

	// Non-darwin/arm64 hosts must degrade cleanly on all 5 control endpoints with zero network I/O.
	var upstreamHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(srv.Close)

	managedBackend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = managedBackend.Close(context.Background()) })

	for _, plat := range []struct{ os, arch string }{
		{"linux", "amd64"},
		{"windows", "amd64"},
		{"darwin", "amd64"},
	} {
		h := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
			StandaloneBackend: managedBackend,
			HostPlatform:      plat.os,
			HostArch:          plat.arch,
		})
		for _, tc := range []struct {
			method string
			path   string
			body   string
		}{
			{http.MethodGet, "/v1/local-models/omlx/hf-recommendations", ""},
			{http.MethodGet, "/v1/local-models/omlx/moe-offload-fit?model_id=qwen3-8b:4bit", ""},
			{http.MethodPost, "/v1/local-models/omlx/hot-cache/clear", `{}`},
			{http.MethodPost, "/v1/local-models/omlx/ssd-cache/clear", `{}`},
			{http.MethodPost, "/v1/local-models/omlx/cache/probe", `{"prompt":"check"}`},
		} {
			rec := httptest.NewRecorder()
			var body io.Reader
			if tc.body != "" {
				body = strings.NewReader(tc.body)
			}
			h.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, body))
			if rec.Code != http.StatusOK {
				t.Fatalf("%s/%s %s %s status=%d body=%s", plat.os, plat.arch, tc.method, tc.path, rec.Code, rec.Body.String())
			}
			var env struct {
				OK   bool `json:"ok"`
				Data struct {
					Supported bool   `json:"supported"`
					Reason    string `json:"reason"`
				} `json:"data"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
				t.Fatalf("decode response: %v", err)
			}
			if !env.OK || env.Data.Supported || env.Data.Reason != OMLXDegradeReasonUnsupportedPlatform {
				t.Fatalf("%s/%s %s %s unexpected envelope: %+v", plat.os, plat.arch, tc.method, tc.path, env)
			}
		}
	}
	if upstreamHits.Load() != 0 {
		t.Fatalf("non-Apple-Silicon degradation must perform 0 upstream hits, got %d", upstreamHits.Load())
	}
}

func TestOMLXWave2NegativeSecurityLoopbackRedirectsAndPathTraversal(t *testing.T) {
	// 1. Non-loopback host rejection across all endpoints.
	for _, badURL := range []string{
		"http://192.168.1.5:8000",
		"http://example.com:8000",
		"http://example.com",
		"https://127.0.0.1:8000",
		"http://127.0.0.1",
		"ftp://127.0.0.1:8000",
	} {
		if _, err := FetchOMLXHFRecommendations(context.Background(), badURL, "k", nil, time.Second); err == nil {
			t.Fatalf("FetchOMLXHFRecommendations(%q) should fail closed", badURL)
		}
		if _, err := FetchOMLXMoEOffloadFit(context.Background(), badURL, "k", "qwen3-8b:4bit", nil, time.Second); err == nil {
			t.Fatalf("FetchOMLXMoEOffloadFit(%q) should fail closed", badURL)
		}
		if _, err := ClearOMLXHotCache(context.Background(), badURL, "k", true, nil, time.Second); err == nil {
			t.Fatalf("ClearOMLXHotCache(%q) should fail closed", badURL)
		}
		if _, err := ClearOMLXSSDCache(context.Background(), badURL, "k", true, nil, time.Second); err == nil {
			t.Fatalf("ClearOMLXSSDCache(%q) should fail closed", badURL)
		}
		if _, err := ProbeOMLXCache(context.Background(), badURL, "k", OMLXCacheProbeRequest{Prompt: "hi"}, nil, time.Second); err == nil {
			t.Fatalf("ProbeOMLXCache(%q) should fail closed", badURL)
		}
	}

	// 2. 3xx redirect rejection across all endpoints.
	redirSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://127.0.0.1:9999/evil", http.StatusFound)
	}))
	t.Cleanup(redirSrv.Close)

	if _, err := FetchOMLXHFRecommendations(context.Background(), redirSrv.URL, "", redirSrv.Client(), time.Second); !errors.Is(err, ErrOMLXRedirectBlocked) {
		t.Fatalf("FetchOMLXHFRecommendations redirect err=%v, want ErrOMLXRedirectBlocked", err)
	}
	if _, err := FetchOMLXMoEOffloadFit(context.Background(), redirSrv.URL, "", "qwen3-8b:4bit", redirSrv.Client(), time.Second); !errors.Is(err, ErrOMLXRedirectBlocked) {
		t.Fatalf("FetchOMLXMoEOffloadFit redirect err=%v, want ErrOMLXRedirectBlocked", err)
	}
	if _, err := ClearOMLXHotCache(context.Background(), redirSrv.URL, "", true, redirSrv.Client(), time.Second); !errors.Is(err, ErrOMLXRedirectBlocked) {
		t.Fatalf("ClearOMLXHotCache redirect err=%v, want ErrOMLXRedirectBlocked", err)
	}
	if _, err := ClearOMLXSSDCache(context.Background(), redirSrv.URL, "", true, redirSrv.Client(), time.Second); !errors.Is(err, ErrOMLXRedirectBlocked) {
		t.Fatalf("ClearOMLXSSDCache redirect err=%v, want ErrOMLXRedirectBlocked", err)
	}
	if _, err := ProbeOMLXCache(context.Background(), redirSrv.URL, "", OMLXCacheProbeRequest{Prompt: "hi"}, redirSrv.Client(), time.Second); !errors.Is(err, ErrOMLXRedirectBlocked) {
		t.Fatalf("ProbeOMLXCache redirect err=%v, want ErrOMLXRedirectBlocked", err)
	}

	// 3. moe-offload-fit path traversal and injection {id} rejection (0 upstream hits).
	var moeHits atomic.Int32
	okSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		moeHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(okSrv.Close)

	badIDs := []string{
		"",
		".",
		"..",
		"../secret",
		"a..b",
		"foo/bar",
		`foo\bar`,
		"foo%2fbar",
		"foo?admin=1",
		"foo#frag",
		"foo\nbar",
		"foo bar",
		strings.Repeat("a", 257),
	}
	for _, badID := range badIDs {
		if _, err := FetchOMLXMoEOffloadFit(context.Background(), okSrv.URL, "", badID, okSrv.Client(), time.Second); !errors.Is(err, ErrInvalidOMLXModelPathSegment) {
			t.Fatalf("FetchOMLXMoEOffloadFit(%q) err=%v, want ErrInvalidOMLXModelPathSegment", badID, err)
		}
	}
	if moeHits.Load() != 0 {
		t.Fatalf("invalid model IDs must never hit upstream server, got %d hits", moeHits.Load())
	}
}

func TestOMLXWave2CacheClearWriteAuthorizationAndNonDisruptiveSuccess(t *testing.T) {
	var hotClears atomic.Int32
	var ssdClears atomic.Int32
	var unloadHits atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/admin/api/hot-cache/clear":
			hotClears.Add(1)
			_, _ = w.Write([]byte(`{"cleared":true,"freed_bytes":536870912,"cleared_entries":14,"message":"Hot RAM prefix cache cleared"}`))
		case "/admin/api/ssd-cache/clear":
			ssdClears.Add(1)
			_, _ = w.Write([]byte(`{"status":"ok","freed_gb":4.5,"blocks_cleared":128}`))
		default:
			if strings.Contains(r.URL.Path, "/unload") {
				unloadHits.Add(1)
			}
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	// External read-only attached oMLX (even WITH an API key!) must be strictly refused with 0 HTTP hits.
	extBackend, err := NewOMLXBackend(OMLXConfig{
		BaseURL:          srv.URL,
		APIKey:           "readonly-admin-key",
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend external: %v", err)
	}
	t.Cleanup(func() { _ = extBackend.Close(context.Background()) })

	if extBackend.CanAdminWrite() {
		t.Fatal("external attached oMLX must not be write-authorized by default")
	}
	if res, err := extBackend.ClearHotCache(context.Background()); !errors.Is(err, ErrReadOnlyExternalEngine) || res.Reason != OMLXDegradeReasonReadOnlyExternalEngine {
		t.Fatalf("external ClearHotCache res=%+v err=%v", res, err)
	}
	if res, err := extBackend.ClearSSDCache(context.Background()); !errors.Is(err, ErrReadOnlyExternalEngine) || res.Reason != OMLXDegradeReasonReadOnlyExternalEngine {
		t.Fatalf("external ClearSSDCache res=%+v err=%v", res, err)
	}

	extHandler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		StandaloneBackend: extBackend,
		HostPlatform:      "darwin",
		HostArch:          "arm64",
	})
	for _, path := range []string{"/v1/local-models/omlx/hot-cache/clear", "/v1/local-models/omlx/ssd-cache/clear"} {
		rec := httptest.NewRecorder()
		extHandler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{}`)))
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), OMLXDegradeReasonReadOnlyExternalEngine) {
			t.Fatalf("external %s status=%d body=%s", path, rec.Code, rec.Body.String())
		}
	}
	if hotClears.Load() != 0 || ssdClears.Load() != 0 {
		t.Fatalf("external read-only rejections must never hit upstream: hot=%d ssd=%d", hotClears.Load(), ssdClears.Load())
	}

	// Managed loopback oMLX succeeds without unloading any models.
	managedBackend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BaseURL:          srv.URL,
		APIKey:           "managed-key",
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend managed: %v", err)
	}
	t.Cleanup(func() { _ = managedBackend.Close(context.Background()) })

	managedHandler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		StandaloneBackend: managedBackend,
		HostPlatform:      "darwin",
		HostArch:          "arm64",
	})

	recHot := httptest.NewRecorder()
	managedHandler.ServeHTTP(recHot, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/hot-cache/clear", strings.NewReader(`{}`)))
	if recHot.Code != http.StatusOK {
		t.Fatalf("managed hot clear status=%d body=%s", recHot.Code, recHot.Body.String())
	}
	var hotEnv struct {
		OK   bool                 `json:"ok"`
		Data OMLXCacheClearResult `json:"data"`
	}
	if err := json.Unmarshal(recHot.Body.Bytes(), &hotEnv); err != nil {
		t.Fatalf("decode hot clear: %v", err)
	}
	if !hotEnv.OK || !hotEnv.Data.Supported || !hotEnv.Data.Cleared || hotEnv.Data.FreedBytes != 536870912 || hotEnv.Data.ClearedEntries != 14 {
		t.Fatalf("unexpected hot clear response: %+v", hotEnv)
	}

	recSSD := httptest.NewRecorder()
	managedHandler.ServeHTTP(recSSD, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/ssd-cache/clear", strings.NewReader(`{}`)))
	if recSSD.Code != http.StatusOK {
		t.Fatalf("managed ssd clear status=%d body=%s", recSSD.Code, recSSD.Body.String())
	}
	var ssdEnv struct {
		OK   bool                 `json:"ok"`
		Data OMLXCacheClearResult `json:"data"`
	}
	if err := json.Unmarshal(recSSD.Body.Bytes(), &ssdEnv); err != nil {
		t.Fatalf("decode ssd clear: %v", err)
	}
	if !ssdEnv.OK || !ssdEnv.Data.Supported || !ssdEnv.Data.Cleared || ssdEnv.Data.FreedBytes == 0 || ssdEnv.Data.ClearedEntries != 128 {
		t.Fatalf("unexpected ssd clear response: %+v", ssdEnv)
	}
	if unloadHits.Load() != 0 {
		t.Fatalf("cache clear must never unload models, got %d unload hits", unloadHits.Load())
	}
}

func TestOMLXWave2CacheProbePrivacyOversizeAndThreeStateSummary(t *testing.T) {
	const secretCanary = "TOP-SECRET-USER-PROMPT-CANARY-948271-DO-NOT-LOG"

	var logBuf bytes.Buffer
	prevLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prevLogger) })

	var receivedPromptLen atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/admin/api/cache/probe" {
			http.NotFound(w, r)
			return
		}
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		if p, ok := req["prompt"].(string); ok {
			receivedPromptLen.Store(int64(len(p)))
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"model_id": "qwen3-8b:4bit",
			"total_tokens": 1000,
			"blocks": [
				{"state": "hot", "tokens": 400},
				{"state": "hot", "tokens": 100},
				{"state": "ssd", "tokens": 300},
				{"state": "miss", "tokens": 200}
			]
		}`))
	}))
	t.Cleanup(srv.Close)

	backend, err := NewOMLXBackend(OMLXConfig{
		BaseURL:          srv.URL,
		APIKey:           "probe-key",
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })

	handler := NewOMLXWave2HTTPHandler(OMLXWave2HTTPOptions{
		StandaloneBackend: backend,
		HostPlatform:      "darwin",
		HostArch:          "arm64",
	})

	// 1. Valid 3-state probe response with secret canary in prompt.
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(
		http.MethodPost,
		"/v1/local-models/omlx/cache/probe",
		strings.NewReader(`{"model_id":"qwen3-8b:4bit","prompt":"`+secretCanary+`"}`),
	))
	if rec.Code != http.StatusOK {
		t.Fatalf("cache probe status=%d body=%s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), secretCanary) {
		t.Fatal("cache probe HTTP response must never echo raw prompt text")
	}
	var env struct {
		OK   bool                 `json:"ok"`
		Data OMLXCacheProbeResult `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode cache probe: %v", err)
	}
	if !env.OK || !env.Data.Supported || env.Data.TotalTokens != 1000 ||
		env.Data.HotRAMBlocks != 2 || env.Data.HotRAMTokens != 500 || env.Data.HotRAMRatio != 0.5 ||
		env.Data.ColdSSDBlocks != 1 || env.Data.ColdSSDTokens != 300 || env.Data.ColdSSDRatio != 0.3 ||
		env.Data.MissBlocks != 1 || env.Data.MissTokens != 200 || env.Data.MissRatio != 0.2 ||
		env.Data.CacheHitRatio != 0.8 {
		t.Fatalf("unexpected 3-state cache probe summary: %+v", env.Data)
	}

	// 2. Exact boundary 65536 bytes succeeds.
	exactPrompt := strings.Repeat("x", MaxOMLXCacheProbePromptBytes)
	exactRes, exactErr := ProbeOMLXCache(context.Background(), srv.URL, "probe-key", OMLXCacheProbeRequest{Prompt: exactPrompt}, srv.Client(), 2*time.Second)
	if exactErr != nil || !exactRes.Supported || receivedPromptLen.Load() != MaxOMLXCacheProbePromptBytes {
		t.Fatalf("exact 65536-byte prompt failed: res=%+v err=%v len=%d", exactRes, exactErr, receivedPromptLen.Load())
	}

	// 3. Oversize prompt (65537 bytes) with secret canary fails closed without echoing prompt!
	oversizePrompt := secretCanary + strings.Repeat("y", MaxOMLXCacheProbePromptBytes)
	if _, err := ProbeOMLXCache(context.Background(), srv.URL, "probe-key", OMLXCacheProbeRequest{Prompt: oversizePrompt}, srv.Client(), 2*time.Second); !errors.Is(err, ErrOMLXCacheProbePromptTooLarge) {
		t.Fatalf("oversize prompt err=%v, want ErrOMLXCacheProbePromptTooLarge", err)
	} else if strings.Contains(err.Error(), secretCanary) {
		t.Fatal("oversize prompt error must never echo raw prompt text")
	}
	recBig := httptest.NewRecorder()
	bigBody, _ := json.Marshal(OMLXCacheProbeRequest{Prompt: oversizePrompt})
	handler.ServeHTTP(recBig, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/cache/probe", bytes.NewReader(bigBody)))
	if recBig.Code != http.StatusRequestEntityTooLarge || !strings.Contains(recBig.Body.String(), "prompt_too_large") {
		t.Fatalf("oversize HTTP status=%d body=%s", recBig.Code, recBig.Body.String())
	}
	if strings.Contains(recBig.Body.String(), secretCanary) {
		t.Fatal("oversize HTTP error body must never echo raw prompt text")
	}

	// 4. Empty prompt fails closed.
	recEmpty := httptest.NewRecorder()
	handler.ServeHTTP(recEmpty, httptest.NewRequest(http.MethodPost, "/v1/local-models/omlx/cache/probe", strings.NewReader(`{"prompt":"   "}`)))
	if recEmpty.Code != http.StatusBadRequest {
		t.Fatalf("empty prompt status=%d, want 400", recEmpty.Code)
	}

	// 5. Privacy hard assertion: captured slog logs must NEVER contain secretCanary!
	if strings.Contains(logBuf.String(), secretCanary) {
		t.Fatalf("privacy violation: raw prompt canary leaked into slog output: %s", logBuf.String())
	}
}

func TestOMLXWave2SelectiveFileListDownloadCompatibility(t *testing.T) {
	weightsDir := filepath.Join(t.TempDir(), "models")

	// Valid unique selective files reuse exact weights directory.
	filtered, err := FilterSelectedDownloadFiles(
		weightsDir,
		[]string{"config.json", "tokenizer.json", "model-00001-of-00002.safetensors", "subdir/weights.safetensors"},
		[]string{"config.json", "subdir/weights.safetensors"},
	)
	if err != nil {
		t.Fatalf("FilterSelectedDownloadFiles valid: %v", err)
	}
	if !slices.Equal(filtered, []string{"config.json", "subdir/weights.safetensors"}) {
		t.Fatalf("filtered=%v", filtered)
	}
	// Duplicate entries must be rejected strictly (uniqueItems: true).
	if _, dupErr := ValidateSelectedDownloadFiles([]string{"config.json", "config.json"}); !errors.Is(dupErr, ErrInvalidSelectedDownloadFiles) {
		t.Fatalf("duplicate selected_files err=%v, want ErrInvalidSelectedDownloadFiles", dupErr)
	}

	// Empty selected list preserves full available list.
	allFiles, err := FilterSelectedDownloadFiles(weightsDir, []string{"config.json", "weights.safetensors"}, nil)
	if err != nil || !slices.Equal(allFiles, []string{"config.json", "weights.safetensors"}) {
		t.Fatalf("allFiles=%v err=%v", allFiles, err)
	}

	// Tool.arguments passes --file flags reusing the exact same --base-dir.
	tool := Tool{BaseDirectory: filepath.Dir(weightsDir)}
	args := tool.arguments(Action{
		Name:          ActionDownload,
		Model:         "qwen3-8b:4bit",
		SelectedFiles: []string{"config.json", "weights.safetensors"},
	})
	joined := strings.Join(args, " ")
	if !strings.Contains(joined, "--file config.json --file weights.safetensors") || !strings.Contains(joined, "--base-dir "+filepath.Dir(weightsDir)) {
		t.Fatalf("unexpected download args: %v", args)
	}
	// Empty SelectedFiles preserves legacy exact argument slice.
	legacyArgs := tool.arguments(Action{Name: ActionDownload, Model: "qwen3-8b:4bit"})
	if strings.Contains(strings.Join(legacyArgs, " "), "--file") {
		t.Fatalf("empty SelectedFiles must not emit --file: %v", legacyArgs)
	}

	// Negative path traversal / injection checks.
	badInputs := [][]string{
		{""},
		{"../secret.safetensors"},
		{"sub/../../escape.bin"},
		{"/etc/passwd"},
		{`C:\Windows\win.ini`},
		{`sub\file.bin`},
		{"--base-dir"},
		{"*.safetensors"},
		{"file.bin?token=1"},
		{"file.bin#frag"},
		{"file\nname.bin"},
		{" padded.bin "},
	}
	for _, bad := range badInputs {
		if _, err := ValidateSelectedDownloadFiles(bad); !errors.Is(err, ErrInvalidSelectedDownloadFiles) {
			t.Fatalf("ValidateSelectedDownloadFiles(%v) err=%v, want ErrInvalidSelectedDownloadFiles", bad, err)
		}
	}

	// Library.Act refuses invalid SelectedFiles fail-closed before starting any job.
	fake := newFakeTool(t)
	lib := newLibrary(t, fake, &recorder{}, time.Second)
	refusal, answered := lib.Act(context.Background(), Action{
		Name:          ActionDownload,
		Model:         "qwen3-8b:4bit",
		SelectedFiles: []string{"../escape.safetensors"},
	}, time.Now().Add(time.Second))
	if !answered || refusal == nil || refusal.Code != "INVALID_SELECTED_FILES" {
		t.Fatalf("expected INVALID_SELECTED_FILES refusal, got refusal=%+v answered=%v", refusal, answered)
	}
}

func TestOMLXWave2SpeculativeDecodingPresetMutualExclusionAnd422Fallback(t *testing.T) {
	caps := ResolveModelPresetCapabilities(EngineOMLX, true, 24<<30, 32768, "qwen3-8b:4bit")
	if !caps.SupportsSpeculativeDecoding {
		t.Fatalf("expected SupportsSpeculativeDecoding=true for managed oMLX: %+v", caps)
	}

	// 1. Valid DFlash & MTP presets pass validation.
	for _, tc := range []struct {
		mode    string
		drafter string
	}{
		{"off", ""},
		{"dflash", "mlx-community/Qwen3-0.6B-4bit"},
		{"mtp", ""},
		{"mtp", "qwen3-mtp-head:4bit"},
	} {
		norm, _, err := ClampAndValidateModelPreset(ModelPreset{
			SpeculativeDecoding: tc.mode,
			SpeculativeDrafter:  tc.drafter,
		}, caps)
		if err != nil {
			t.Fatalf("valid speculative preset (%q, %q) failed: %v", tc.mode, tc.drafter, err)
		}
		if norm.SpeculativeDecoding != tc.mode || norm.SpeculativeDrafter != tc.drafter {
			t.Fatalf("unexpected normalized preset: %+v", norm)
		}
	}

	// 2. Invalid enums, drafter injection, and drafter-while-off fail closed.
	for _, tc := range []struct {
		name   string
		preset ModelPreset
	}{
		{"uppercase_DFLASH", ModelPreset{SpeculativeDecoding: "DFLASH"}},
		{"whitespace_mtp", ModelPreset{SpeculativeDecoding: " mtp "}},
		{"unknown_mode", ModelPreset{SpeculativeDecoding: "eagle"}},
		{"drafter_with_off", ModelPreset{SpeculativeDecoding: "off", SpeculativeDrafter: "draft:4bit"}},
		{"drafter_with_empty", ModelPreset{SpeculativeDecoding: "", SpeculativeDrafter: "draft:4bit"}},
		{"drafter_traversal", ModelPreset{SpeculativeDecoding: "dflash", SpeculativeDrafter: "../evil"}},
		{"drafter_whitespace", ModelPreset{SpeculativeDecoding: "dflash", SpeculativeDrafter: "draft model"}},
		{"drafter_leading_dash", ModelPreset{SpeculativeDecoding: "dflash", SpeculativeDrafter: "--flag"}},
		{"drafter_control_char", ModelPreset{SpeculativeDecoding: "dflash", SpeculativeDrafter: "draft\nmodel"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, _, err := ClampAndValidateModelPreset(tc.preset, caps); err == nil {
				t.Fatalf("%s: expected error, got nil", tc.name)
			}
		})
	}

	// 3. Mutual-exclusion guard: LoRA and MoE Offload conflicts return structured 409 codes and never overwrite disk.
	stateDir := t.TempDir()
	store := NewModelPresetStore(stateDir, nil)
	seedPreset := ModelPreset{KVCacheCompression: "affine8"}
	if _, _, err := store.Set("qwen3-8b:4bit", seedPreset, caps); err != nil {
		t.Fatalf("seed preset: %v", err)
	}

	// 3a. Conflict via preset lora_adapter & moe_offload_enabled.
	baseHandler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir:              stateDir,
		StandaloneManagedOMLX: true,
	})
	recLoRA := httptest.NewRecorder()
	baseHandler.ServeHTTP(recLoRA, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
		"model_id": "qwen3-8b:4bit",
		"engine": "omlx",
		"preset": {"speculative_decoding": "dflash", "lora_adapter": "my-lora-v1"}
	}`)))
	if recLoRA.Code != http.StatusConflict || !strings.Contains(recLoRA.Body.String(), "speculative_lora_conflict") {
		t.Fatalf("expected 409 speculative_lora_conflict, got %d %s", recLoRA.Code, recLoRA.Body.String())
	}

	recMoE := httptest.NewRecorder()
	baseHandler.ServeHTTP(recMoE, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
		"model_id": "qwen3-8b:4bit",
		"engine": "omlx",
		"preset": {"speculative_decoding": "mtp", "moe_offload_enabled": true}
	}`)))
	if recMoE.Code != http.StatusConflict || !strings.Contains(recMoE.Body.String(), "speculative_moe_offload_conflict") {
		t.Fatalf("expected 409 speculative_moe_offload_conflict, got %d %s", recMoE.Code, recMoE.Body.String())
	}

	// 3b. Conflict via active model/capability state (StandaloneHasActiveLoRA / StandaloneMoEOffloadEnabled).
	loraCapHandler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir:                stateDir,
		StandaloneManagedOMLX:   true,
		StandaloneHasActiveLoRA: true,
	})
	recCapLoRA := httptest.NewRecorder()
	loraCapHandler.ServeHTTP(recCapLoRA, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
		"model_id": "qwen3-8b:4bit",
		"engine": "omlx",
		"preset": {"speculative_decoding": "dflash"}
	}`)))
	if recCapLoRA.Code != http.StatusConflict || !strings.Contains(recCapLoRA.Body.String(), "speculative_lora_conflict") {
		t.Fatalf("expected 409 speculative_lora_conflict from active LoRA cap, got %d %s", recCapLoRA.Code, recCapLoRA.Body.String())
	}

	moeCapHandler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir:                    stateDir,
		StandaloneManagedOMLX:       true,
		StandaloneMoEOffloadEnabled: true,
	})
	recCapMoE := httptest.NewRecorder()
	moeCapHandler.ServeHTTP(recCapMoE, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
		"model_id": "qwen3-8b:4bit",
		"engine": "omlx",
		"preset": {"speculative_decoding": "mtp"}
	}`)))
	if recCapMoE.Code != http.StatusConflict || !strings.Contains(recCapMoE.Body.String(), "speculative_moe_offload_conflict") {
		t.Fatalf("expected 409 speculative_moe_offload_conflict from active MoE offload cap, got %d %s", recCapMoE.Code, recCapMoE.Body.String())
	}

	// Verify seed preset was never silently overwritten by any rejected conflict.
	persisted, found, err := store.Get("qwen3-8b:4bit")
	if err != nil || !found || persisted.KVCacheCompression != "affine8" || persisted.SpeculativeDecoding != "" {
		t.Fatalf("rejected conflict mutated persisted preset: found=%v preset=%+v err=%v", found, persisted, err)
	}

	// 3c. Enabling DFlash then switching to "off" cleanly clears speculative_drafter.
	recEnable := httptest.NewRecorder()
	baseHandler.ServeHTTP(recEnable, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
		"model_id": "qwen3-8b:4bit",
		"engine": "omlx",
		"preset": {"speculative_decoding": "dflash", "speculative_drafter": "qwen3-draft:4bit"}
	}`)))
	if recEnable.Code != http.StatusOK {
		t.Fatalf("enable dflash status=%d body=%s", recEnable.Code, recEnable.Body.String())
	}
	recOff := httptest.NewRecorder()
	baseHandler.ServeHTTP(recOff, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
		"model_id": "qwen3-8b:4bit",
		"engine": "omlx",
		"preset": {"speculative_decoding": "off"}
	}`)))
	if recOff.Code != http.StatusOK {
		t.Fatalf("disable dflash status=%d body=%s", recOff.Code, recOff.Body.String())
	}
	afterOff, _, _ := store.Get("qwen3-8b:4bit")
	if afterOff.SpeculativeDecoding != "off" || afterOff.SpeculativeDrafter != "" {
		t.Fatalf("switching speculative_decoding to off must clear drafter: %+v", afterOff)
	}

	// 4. Live upstream GET /admin/api/models/{id}/settings LoRA/MoE conflict detection + 422 extra_forbidden degradation!
	var (
		mu             sync.Mutex
		putPayloads    []map[string]any
		upstreamLoRA   bool
		rejectSpec422  bool
		rejectPower500 bool
	)
	omlxSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/admin/api/models/qwen3-8b:4bit/settings" {
			mu.Lock()
			hasLoRA := upstreamLoRA
			rejSpec := rejectSpec422
			rejPow := rejectPower500
			mu.Unlock()
			if r.Method == http.MethodGet {
				if hasLoRA {
					_, _ = w.Write([]byte(`{"lora_path":"/weights/my-lora"}`))
				} else {
					_, _ = w.Write([]byte(`{"turboquant_kv_enabled":false}`))
				}
				return
			}
			if r.Method == http.MethodPut {
				var body map[string]any
				_ = json.NewDecoder(r.Body).Decode(&body)
				mu.Lock()
				putPayloads = append(putPayloads, body)
				mu.Unlock()
				if rejSpec {
					if _, hasSpec := body["speculative_decoding"]; hasSpec {
						w.WriteHeader(http.StatusUnprocessableEntity)
						_, _ = w.Write([]byte(`{"detail":[{"type":"extra_forbidden","loc":["body","speculative_decoding"]}]}`))
						return
					}
				}
				if rejPow {
					if _, hasPow := body["gpu_power_limit_w"]; hasPow {
						w.WriteHeader(http.StatusInternalServerError)
						return
					}
				}
				_, _ = w.Write([]byte(`{"ok":true}`))
				return
			}
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(omlxSrv.Close)

	managedOMLX, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BaseURL:          omlxSrv.URL,
		APIKey:           "admin-key",
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = managedOMLX.Close(context.Background()) })

	// 4a. Live upstream LoRA detected via DetectModelSpeculativeConflicts.
	mu.Lock()
	upstreamLoRA = true
	mu.Unlock()
	hasLoRA, hasMoE := managedOMLX.DetectModelSpeculativeConflicts(context.Background(), "qwen3-8b:4bit")
	if !hasLoRA || hasMoE {
		t.Fatalf("DetectModelSpeculativeConflicts = (%v, %v), want (true, false)", hasLoRA, hasMoE)
	}

	// 4b. Older oMLX HTTP 422 extra_forbidden degrades speculative_decoding while applying kv_cache_compression cleanly.
	mu.Lock()
	upstreamLoRA = false
	rejectSpec422 = true
	mu.Unlock()
	targetPreset := &ModelPreset{
		KVCacheCompression:  "affine8",
		SpeculativeDecoding: "dflash",
		SpeculativeDrafter:  "qwen3-draft:4bit",
	}
	report, err := managedOMLX.ApplyModelPresetV2SettingsWithDegradation(context.Background(), "qwen3-8b:4bit", targetPreset, nil, OMLXV2ExplicitClears{})
	if err != nil {
		t.Fatalf("422 fallback failed: %v", err)
	}
	if !report.Degraded || !slices.Equal(report.UnsupportedFields, []string{"speculative_decoding"}) || !slices.Equal(report.AppliedFields, []string{"kv_cache_compression"}) {
		t.Fatalf("unexpected 422 degradation report: %+v", report)
	}
	stripped := StripUnsupportedPresetFields(*targetPreset, nil, report.UnsupportedFields)
	if stripped.SpeculativeDecoding != "" || stripped.SpeculativeDrafter != "" || stripped.KVCacheCompression != "affine8" {
		t.Fatalf("StripUnsupportedPresetFields left orphan speculative fields: %+v", stripped)
	}

	// 4c. External read-only oMLX backend rejects preset settings writes fail-closed.
	extOMLX, err := NewOMLXBackend(OMLXConfig{
		BaseURL:          omlxSrv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend ext: %v", err)
	}
	t.Cleanup(func() { _ = extOMLX.Close(context.Background()) })
	groups := BuildOMLXModelSettingsGroups(&ModelPreset{SpeculativeDecoding: "mtp"}, nil, OMLXV2ExplicitClears{})
	if _, err := extOMLX.ConfigureModelSettingsWithDegradation(context.Background(), "qwen3-8b:4bit", groups); !errors.Is(err, ErrReadOnlyEngine) {
		t.Fatalf("external oMLX settings write err=%v, want ErrReadOnlyEngine", err)
	}
}

func TestOMLXWave2HTTP503MetalOOMClassificationVs500Crash(t *testing.T) {
	oomBody := []byte(`{"error":{"code":"metal_oom","type":"out_of_memory"}}`)
	cls503 := ClassifyOMLXHTTPStatus(http.StatusServiceUnavailable, oomBody, "decode")
	if cls503.Code != OMLXFailureCodeMetalOOM || !cls503.IsMetalOOM || cls503.IsServerCrash || !cls503.MemoryPressure || !cls503.Retryable {
		t.Fatalf("unexpected HTTP 503 Metal OOM classification: %+v", cls503)
	}
	if !slices.Contains(cls503.SuggestedActions, OMLXActionEnableKVCacheCompression) ||
		!slices.Contains(cls503.SuggestedActions, OMLXActionReduceContextLength) ||
		!slices.Contains(cls503.SuggestedActions, OMLXActionUseSmallerQuantization) {
		t.Fatalf("missing actionable downshift suggestions: %+v", cls503.SuggestedActions)
	}

	// Generic 503 without structured OOM evidence or from non-inference admin op must NOT classify as Metal OOM.
	clsGeneric503 := ClassifyOMLXHTTPStatus(http.StatusServiceUnavailable, []byte(`{"error":{"code":"service_unavailable"}}`), "decode")
	if clsGeneric503.IsMetalOOM || clsGeneric503.Retryable || clsGeneric503.Code != OMLXFailureCodeServiceUnavailable {
		t.Fatalf("generic 503 misclassified as Metal OOM: %+v", clsGeneric503)
	}
	clsAdmin503 := ClassifyOMLXHTTPStatus(http.StatusServiceUnavailable, oomBody, "settings")
	if clsAdmin503.IsMetalOOM || clsAdmin503.Retryable || clsAdmin503.Code != OMLXFailureCodeServiceUnavailable {
		t.Fatalf("admin 503 misclassified as Metal OOM: %+v", clsAdmin503)
	}

	cls500 := ClassifyOMLXHTTPStatus(http.StatusInternalServerError, oomBody, "decode")
	if cls500.Code != OMLXFailureCodeServerError || cls500.IsMetalOOM || !cls500.IsServerCrash || cls500.MemoryPressure || cls500.Retryable {
		t.Fatalf("unexpected HTTP 500 classification: %+v", cls500)
	}

	// Verify real OMLXBackend.MicroProbe HTTP 503 Metal OOM vs generic 503 vs HTTP 500.
	var (
		statusToReturn atomic.Int32
		bodyMu         sync.Mutex
		bodyToReturn   = `{"error":{"code":"metal_oom"}}`
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		bodyMu.Lock()
		payload := bodyToReturn
		bodyMu.Unlock()
		w.WriteHeader(int(statusToReturn.Load()))
		_, _ = w.Write([]byte(payload))
	}))
	t.Cleanup(srv.Close)

	backend, err := NewOMLXBackend(OMLXConfig{
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Close(context.Background()) })

	statusToReturn.Store(http.StatusServiceUnavailable)
	err503 := backend.MicroProbe(context.Background(), "qwen3-8b:4bit")
	got503, ok := ClassifyOMLXError(err503)
	if !ok || !got503.IsMetalOOM || got503.Code != OMLXFailureCodeMetalOOM || got503.IsServerCrash {
		t.Fatalf("MicroProbe 503 Metal OOM classification = %+v ok=%v err=%v", got503, ok, err503)
	}

	bodyMu.Lock()
	bodyToReturn = `{"error":{"code":"service_unavailable"}}`
	bodyMu.Unlock()
	errGeneric503 := backend.MicroProbe(context.Background(), "qwen3-8b:4bit")
	gotGeneric503, ok := ClassifyOMLXError(errGeneric503)
	if !ok || gotGeneric503.IsMetalOOM || gotGeneric503.Code != OMLXFailureCodeServiceUnavailable {
		t.Fatalf("MicroProbe generic 503 classification = %+v ok=%v err=%v", gotGeneric503, ok, errGeneric503)
	}

	statusToReturn.Store(http.StatusInternalServerError)
	err500 := backend.MicroProbe(context.Background(), "qwen3-8b:4bit")
	got500, ok := ClassifyOMLXError(err500)
	if !ok || got500.IsMetalOOM || !got500.IsServerCrash || got500.Code != OMLXFailureCodeServerError {
		t.Fatalf("MicroProbe 500 classification = %+v ok=%v err=%v", got500, ok, err500)
	}

	// Non-oMLX engines (including generic "mlx" and "llama.cpp") must not classify as oMLX Metal OOM.
	for _, nonOMLX := range []string{"llama.cpp", EngineMLX, "ollama", ""} {
		if _, ok := ClassifyOMLXStructuredFailure(nonOMLX, http.StatusServiceUnavailable, "metal_oom", oomBody); ok {
			t.Fatalf("%q 503 must not be classified as oMLX Metal OOM", nonOMLX)
		}
	}
	if cls, ok := ClassifyOMLXStructuredFailure("omlx", http.StatusServiceUnavailable, "metal_oom", nil); !ok || !cls.IsMetalOOM {
		t.Fatalf("omlx 503 with metal_oom code should classify as Metal OOM, got %+v ok=%v", cls, ok)
	}
	if cls, ok := ClassifyOMLXStructuredFailure("omlx", http.StatusServiceUnavailable, "service_unavailable", nil); !ok || cls.IsMetalOOM || cls.Retryable {
		t.Fatalf("omlx 503 without OOM evidence must not classify as Metal OOM, got %+v ok=%v", cls, ok)
	}
	// Ensure Library.Snapshot row shape compatibility compiles cleanly.
	_ = wire.LocalModel{}
}

func TestUnifiedLocalModelsControlHandlerDispatchesOMLXWave2Routes(t *testing.T) {
	presets := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir:     t.TempDir(),
		HostPlatform: "darwin",
		HostArch:     "arm64",
	})
	mux := NewUnifiedLocalModelsControlHandler(nil, nil, presets)

	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/v1/local-models/omlx/hf-recommendations", ""},
		{http.MethodGet, "/v1/local-models/omlx/moe-offload-fit?model_id=qwen3-8b:4bit", ""},
		{http.MethodPost, "/v1/local-models/omlx/hot-cache/clear", `{}`},
		{http.MethodPost, "/v1/local-models/omlx/ssd-cache/clear", `{}`},
		{http.MethodPost, "/v1/local-models/omlx/cache/probe", `{"prompt":"hello"}`},
		{http.MethodPost, "/v1/local-models/omlx/download", `{"model_id":"qwen3-8b:4bit","selected_files":["config.json"]}`},
	} {
		rec := httptest.NewRecorder()
		var body io.Reader
		if tc.body != "" {
			body = strings.NewReader(tc.body)
		}
		mux.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, body))
		if rec.Code == http.StatusNotFound {
			t.Fatalf("%s %s returned 404 via unified control mux: %s", tc.method, tc.path, rec.Body.String())
		}
	}
}

func TestParseOMLXCacheProbeOverflowSaturationAndExactRatios(t *testing.T) {
	t.Parallel()
	fixedNow := time.Date(2026, 12, 29, 12, 0, 0, 0, time.UTC)

	t.Run("ChaosQAR13_MaxInt64PlusColdAndMiss_NeverWrapsNegativeOrZerosRatios", func(t *testing.T) {
		t.Parallel()
		const payload = `{"model_id":"m1","hot_ram_blocks":9223372036854775807,"cold_ssd_blocks":10,"miss_blocks":5,"hot_ram_tokens":9223372036854775807,"cold_ssd_tokens":10}`
		res, err := ParseOMLXCacheProbe([]byte(payload), "", fixedNow)
		if err != nil {
			t.Fatalf("ParseOMLXCacheProbe error: %v", err)
		}
		if res.TotalBlocks != math.MaxInt64 {
			t.Fatalf("TotalBlocks = %d, want math.MaxInt64 (%d)", res.TotalBlocks, int64(math.MaxInt64))
		}
		if res.TotalTokens != math.MaxInt64 {
			t.Fatalf("TotalTokens = %d, want math.MaxInt64 (%d)", res.TotalTokens, int64(math.MaxInt64))
		}
		if res.HotRAMRatio <= 0.9999 || res.HotRAMRatio > 1.0 {
			t.Fatalf("HotRAMRatio = %v, want strictly in (0.9999, 1.0]", res.HotRAMRatio)
		}
		if res.CacheHitRatio <= 0.9999 || res.CacheHitRatio > 1.0 {
			t.Fatalf("CacheHitRatio = %v, want strictly in (0.9999, 1.0]", res.CacheHitRatio)
		}
		if res.ColdSSDRatio < 0 || res.ColdSSDRatio > 1.0 || res.MissRatio < 0 || res.MissRatio > 1.0 {
			t.Fatalf("out-of-range cold/miss ratios: cold=%v miss=%v", res.ColdSSDRatio, res.MissRatio)
		}
	})

	t.Run("MixedExtremeMaxInt64_ExactFloat64DenominatorNotSaturatedTotal", func(t *testing.T) {
		t.Parallel()

		// 1. hot=MaxInt64, cold=0, miss=MaxInt64 -> HotRAMRatio == 0.5, CacheHitRatio == 0.5 (NOT 1.0!).
		resHalf, err := ParseOMLXCacheProbe([]byte(`{
			"model_id": "m1",
			"hot_ram_blocks": 9223372036854775807,
			"miss_blocks": 9223372036854775807,
			"hot_ram_tokens": 9223372036854775807,
			"miss_tokens": 9223372036854775807
		}`), "", fixedNow)
		if err != nil {
			t.Fatalf("ParseOMLXCacheProbe half error: %v", err)
		}
		if resHalf.TotalBlocks != math.MaxInt64 || resHalf.TotalTokens != math.MaxInt64 {
			t.Fatalf("half totals = (%d, %d), want (MaxInt64, MaxInt64)", resHalf.TotalBlocks, resHalf.TotalTokens)
		}
		if resHalf.HotRAMRatio != 0.5 || resHalf.MissRatio != 0.5 || resHalf.CacheHitRatio != 0.5 || resHalf.ColdSSDRatio != 0 {
			t.Fatalf("half ratios = (hot=%v cold=%v miss=%v hit=%v), want (0.5, 0, 0.5, 0.5)",
				resHalf.HotRAMRatio, resHalf.ColdSSDRatio, resHalf.MissRatio, resHalf.CacheHitRatio)
		}

		// 2. Blocks-only hot=MaxInt64, miss=MaxInt64 -> HotRAMRatio == 0.5, CacheHitRatio == 0.5.
		resBlocksHalf, err := ParseOMLXCacheProbe([]byte(`{
			"model_id": "m1",
			"hot_ram_blocks": 9223372036854775807,
			"miss_blocks": 9223372036854775807
		}`), "", fixedNow)
		if err != nil {
			t.Fatalf("ParseOMLXCacheProbe blocks-only half error: %v", err)
		}
		if resBlocksHalf.TotalBlocks != math.MaxInt64 || resBlocksHalf.TotalTokens != 0 {
			t.Fatalf("blocks-only half totals = (%d, %d), want (MaxInt64, 0)", resBlocksHalf.TotalBlocks, resBlocksHalf.TotalTokens)
		}
		if resBlocksHalf.HotRAMRatio != 0.5 || resBlocksHalf.MissRatio != 0.5 || resBlocksHalf.CacheHitRatio != 0.5 {
			t.Fatalf("blocks-only half ratios = %+v", resBlocksHalf)
		}

		// 3. hot=MaxInt64, cold=MaxInt64, miss=MaxInt64 -> HotRAMRatio ~ 1/3, CacheHitRatio ~ 2/3.
		resThirds, err := ParseOMLXCacheProbe([]byte(`{
			"model_id": "m1",
			"hot_ram_blocks": 9223372036854775807,
			"cold_ssd_blocks": 9223372036854775807,
			"miss_blocks": 9223372036854775807,
			"hot_ram_tokens": 9223372036854775807,
			"cold_ssd_tokens": 9223372036854775807,
			"miss_tokens": 9223372036854775807
		}`), "", fixedNow)
		if err != nil {
			t.Fatalf("ParseOMLXCacheProbe thirds error: %v", err)
		}
		if resThirds.TotalBlocks != math.MaxInt64 || resThirds.TotalTokens != math.MaxInt64 {
			t.Fatalf("thirds totals = (%d, %d), want (MaxInt64, MaxInt64)", resThirds.TotalBlocks, resThirds.TotalTokens)
		}
		if math.Abs(resThirds.HotRAMRatio-(1.0/3.0)) > 1e-4 ||
			math.Abs(resThirds.ColdSSDRatio-(1.0/3.0)) > 1e-4 ||
			math.Abs(resThirds.MissRatio-(1.0/3.0)) > 1e-4 ||
			math.Abs(resThirds.CacheHitRatio-(2.0/3.0)) > 1e-4 {
			t.Fatalf("thirds ratios = (hot=%v cold=%v miss=%v hit=%v), want (~0.3333, ~0.3333, ~0.3333, ~0.6667)",
				resThirds.HotRAMRatio, resThirds.ColdSSDRatio, resThirds.MissRatio, resThirds.CacheHitRatio)
		}

		// 4. Per-block array aggregation with extreme token counts must saturate int64 counters
		// without wrapping negative while preserving unsaturated same-tier token mass for ratios.
		resBlockList, err := ParseOMLXCacheProbe([]byte(`{
			"model_id": "m1",
			"blocks": [
				{"state": "hot", "tokens": 9223372036854775807},
				{"state": "hot", "tokens": 500},
				{"state": "miss", "tokens": 9223372036854775807}
			]
		}`), "", fixedNow)
		if err != nil {
			t.Fatalf("ParseOMLXCacheProbe block list overflow error: %v", err)
		}
		if resBlockList.HotRAMTokens != math.MaxInt64 || resBlockList.TotalTokens != math.MaxInt64 || resBlockList.TotalBlocks != 3 {
			t.Fatalf("block list overflow counters = %+v", resBlockList)
		}
		if resBlockList.HotRAMRatio != 0.5 || resBlockList.MissRatio != 0.5 || resBlockList.CacheHitRatio != 0.5 {
			t.Fatalf("block list overflow ratios = %+v", resBlockList)
		}

		// 5. Two MaxInt64 hot blocks plus one MaxInt64 miss block must retain 2/3 hot/hit and 1/3 miss
		// ratios rather than clipping same-tier hot token mass to 1*MaxInt64 (0.5) before division.
		resSameTierMass, err := ParseOMLXCacheProbe([]byte(`{
			"blocks": [
				{"state": "hot", "tokens": 9223372036854775807},
				{"state": "hot", "tokens": 9223372036854775807},
				{"state": "miss", "tokens": 9223372036854775807}
			]
		}`), "", fixedNow)
		if err != nil {
			t.Fatalf("ParseOMLXCacheProbe same-tier MaxInt64 mass error: %v", err)
		}
		if resSameTierMass.TotalBlocks != 3 ||
			resSameTierMass.TotalTokens != math.MaxInt64 ||
			resSameTierMass.HotRAMBlocks != 2 ||
			resSameTierMass.HotRAMTokens != math.MaxInt64 ||
			resSameTierMass.MissBlocks != 1 ||
			resSameTierMass.MissTokens != math.MaxInt64 {
			t.Fatalf("same-tier MaxInt64 counters = %+v", resSameTierMass)
		}
		if math.Abs(resSameTierMass.HotRAMRatio-(2.0/3.0)) > 1e-4 ||
			math.Abs(resSameTierMass.CacheHitRatio-(2.0/3.0)) > 1e-4 ||
			math.Abs(resSameTierMass.MissRatio-(1.0/3.0)) > 1e-4 ||
			resSameTierMass.ColdSSDRatio != 0 {
			t.Fatalf("same-tier MaxInt64 ratios = (hot=%v cold=%v miss=%v hit=%v), want (~0.6667, 0, ~0.3333, ~0.6667)",
				resSameTierMass.HotRAMRatio, resSameTierMass.ColdSSDRatio, resSameTierMass.MissRatio, resSameTierMass.CacheHitRatio)
		}

		// 6. Multi-block MaxInt64 across all three tiers (2 hot + 1 cold + 1 miss), even when
		// explicit total_tokens is upstream-saturated at MaxInt64, yields exact 0.5 / 0.25 / 0.25 / 0.75.
		resFourBlocks, err := ParseOMLXCacheProbe([]byte(`{
			"total_tokens": 9223372036854775807,
			"blocks": [
				{"state": "hot", "tokens": 9223372036854775807},
				{"state": "ram", "tokens": 9223372036854775807},
				{"state": "cold_ssd", "tokens": 9223372036854775807},
				{"state": "miss", "tokens": 9223372036854775807}
			]
		}`), "", fixedNow)
		if err != nil {
			t.Fatalf("ParseOMLXCacheProbe 4-block MaxInt64 error: %v", err)
		}
		if resFourBlocks.TotalBlocks != 4 || resFourBlocks.TotalTokens != math.MaxInt64 {
			t.Fatalf("4-block MaxInt64 totals = (%d, %d), want (4, MaxInt64)", resFourBlocks.TotalBlocks, resFourBlocks.TotalTokens)
		}
		if resFourBlocks.HotRAMRatio != 0.5 || resFourBlocks.ColdSSDRatio != 0.25 ||
			resFourBlocks.MissRatio != 0.25 || resFourBlocks.CacheHitRatio != 0.75 {
			t.Fatalf("4-block MaxInt64 ratios = %+v", resFourBlocks)
		}

		// 7. Positive top-level tier counter override takes precedence over blocks without double counting.
		resOverride, err := ParseOMLXCacheProbe([]byte(`{
			"hot_ram_tokens": 500,
			"blocks": [
				{"state": "hot", "tokens": 9223372036854775807},
				{"state": "miss", "tokens": 500}
			]
		}`), "", fixedNow)
		if err != nil {
			t.Fatalf("ParseOMLXCacheProbe override error: %v", err)
		}
		if resOverride.HotRAMTokens != 500 || resOverride.MissTokens != 500 || resOverride.TotalTokens != 1000 {
			t.Fatalf("override counters = %+v, want (500, 500, 1000)", resOverride)
		}
		if resOverride.HotRAMRatio != 0.5 || resOverride.MissRatio != 0.5 || resOverride.CacheHitRatio != 0.5 {
			t.Fatalf("override ratios = %+v, want 0.5/0.5/0.5", resOverride)
		}
	})

	t.Run("ZerosNormalCountsAndNegativeClamping", func(t *testing.T) {
		t.Parallel()

		// All zeros.
		resZero, err := ParseOMLXCacheProbe([]byte(`{"model_id":"m-zero"}`), "", fixedNow)
		if err != nil {
			t.Fatalf("ParseOMLXCacheProbe zero error: %v", err)
		}
		if resZero.TotalBlocks != 0 || resZero.TotalTokens != 0 ||
			resZero.HotRAMRatio != 0 || resZero.ColdSSDRatio != 0 || resZero.MissRatio != 0 || resZero.CacheHitRatio != 0 {
			t.Fatalf("all-zero probe unexpected result: %+v", resZero)
		}

		// Normal small counts.
		resNormal, err := ParseOMLXCacheProbe([]byte(`{
			"model_id": "m-normal",
			"hot_ram_blocks": 5,
			"cold_ssd_blocks": 3,
			"miss_blocks": 2,
			"hot_ram_tokens": 500,
			"cold_ssd_tokens": 300,
			"miss_tokens": 200
		}`), "", fixedNow)
		if err != nil {
			t.Fatalf("ParseOMLXCacheProbe normal error: %v", err)
		}
		if resNormal.TotalBlocks != 10 || resNormal.TotalTokens != 1000 ||
			resNormal.HotRAMRatio != 0.5 || resNormal.ColdSSDRatio != 0.3 || resNormal.MissRatio != 0.2 || resNormal.CacheHitRatio != 0.8 {
			t.Fatalf("normal probe unexpected result: %+v", resNormal)
		}

		// Negative inputs and out-of-bounds explicit ratios safely clamped.
		resNeg, err := ParseOMLXCacheProbe([]byte(`{
			"model_id": "m-neg",
			"total_blocks": -50,
			"total_tokens": -100,
			"prompt_tokens": -100,
			"hot_ram_blocks": -5,
			"cold_ssd_blocks": -3,
			"miss_blocks": -2,
			"hot_ram_tokens": -500,
			"cold_ssd_tokens": -300,
			"miss_tokens": -200,
			"hot_ram_ratio": -0.5,
			"cold_ssd_ratio": 2.5
		}`), "", fixedNow)
		if err != nil {
			t.Fatalf("ParseOMLXCacheProbe negative error: %v", err)
		}
		if resNeg.TotalBlocks != 0 || resNeg.TotalTokens != 0 ||
			resNeg.HotRAMBlocks != 0 || resNeg.ColdSSDBlocks != 0 || resNeg.MissBlocks != 0 ||
			resNeg.HotRAMTokens != 0 || resNeg.ColdSSDTokens != 0 || resNeg.MissTokens != 0 ||
			resNeg.HotRAMRatio != 0 || resNeg.ColdSSDRatio != 1.0 || resNeg.CacheHitRatio != 1.0 {
			t.Fatalf("negative clamping unexpected result: %+v", resNeg)
		}

		// Mixed negative and positive counts ignore negative tiers without subtracting from total.
		resMixedNeg, err := ParseOMLXCacheProbe([]byte(`{
			"model_id": "m-mixed-neg",
			"hot_ram_tokens": 300,
			"cold_ssd_tokens": -100,
			"miss_tokens": 100
		}`), "", fixedNow)
		if err != nil {
			t.Fatalf("ParseOMLXCacheProbe mixed negative error: %v", err)
		}
		if resMixedNeg.TotalTokens != 400 || resMixedNeg.ColdSSDTokens != 0 ||
			resMixedNeg.HotRAMRatio != 0.75 || resMixedNeg.ColdSSDRatio != 0 || resMixedNeg.MissRatio != 0.25 || resMixedNeg.CacheHitRatio != 0.75 {
			t.Fatalf("mixed negative clamping unexpected result: %+v", resMixedNeg)
		}
	})
}
