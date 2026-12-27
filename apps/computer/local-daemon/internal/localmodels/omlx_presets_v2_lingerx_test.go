package localmodels

import (
	"context"
	"encoding/json"
	"errors"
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
)

func TestOMLXPresetV2ValidationBoundsAndGuards(t *testing.T) {
	vlmCaps := ApplyModelVisionCapability(
		ResolveModelPresetCapabilities(EngineOMLX, true, 24<<30, 32768, "qwen2.5-vl-7b:4bit"),
		true,
	)
	if !vlmCaps.IsVLM ||
		!vlmCaps.SupportsKVCacheCompression ||
		!vlmCaps.SupportsSkipVisionEncoder ||
		!vlmCaps.SupportsGPUPowerLimit ||
		!vlmCaps.SupportsThinkingBudget ||
		!vlmCaps.KVCacheCompressionRequiresReload ||
		!vlmCaps.KVCacheCompressionInvalidatesLegacyPrefix ||
		vlmCaps.KVCacheCompressionNote == "" {
		t.Fatalf("unexpected managed oMLX VLM capabilities: %+v", vlmCaps)
	}
	if vlmCaps.Bounds.GPUPowerLimitWMin != 10 || vlmCaps.Bounds.GPUPowerLimitWMax != 120 ||
		vlmCaps.Bounds.ThinkingBudgetTokensMin != 256 || vlmCaps.Bounds.ThinkingBudgetTokensMax != 32768 {
		t.Fatalf("unexpected v2 bounds: %+v", vlmCaps.Bounds)
	}

	// Valid values at exact lower boundaries succeed with exact lowercase enum.
	validPreset, clamped, err := ClampAndValidateModelPreset(ModelPreset{
		KVCacheCompression:   "affine8",
		SkipVisionEncoder:    presetBoolPtr(true),
		GPUPowerLimitW:       presetIntPtr(10),
		ThinkingBudgetTokens: presetIntPtr(256),
	}, vlmCaps)
	if err != nil {
		t.Fatalf("valid lower-bound preset failed: %v", err)
	}
	if len(clamped) != 0 || validPreset.KVCacheCompression != "affine8" ||
		validPreset.SkipVisionEncoder == nil || !*validPreset.SkipVisionEncoder ||
		validPreset.GPUPowerLimitW == nil || *validPreset.GPUPowerLimitW != 10 ||
		validPreset.ThinkingBudgetTokens == nil || *validPreset.ThinkingBudgetTokens != 256 {
		t.Fatalf("unexpected normalized preset: %+v clamped=%v", validPreset, clamped)
	}

	upperPreset, _, err := ClampAndValidateModelPreset(ModelPreset{
		KVCacheCompression:   "affine4",
		SkipVisionEncoder:    presetBoolPtr(false),
		GPUPowerLimitW:       presetIntPtr(120),
		ThinkingBudgetTokens: presetIntPtr(32768),
	}, vlmCaps)
	if err != nil {
		t.Fatalf("valid upper-bound preset failed: %v", err)
	}
	if upperPreset.KVCacheCompression != "affine4" || *upperPreset.GPUPowerLimitW != 120 || *upperPreset.ThinkingBudgetTokens != 32768 {
		t.Fatalf("unexpected upper-bound preset: %+v", upperPreset)
	}

	// Out-of-range GPU power, thinking budget, and invalid KV enum must fail closed.
	invalidCases := []struct {
		name   string
		preset ModelPreset
	}{
		{"gpu_power_9W", ModelPreset{GPUPowerLimitW: presetIntPtr(9)}},
		{"gpu_power_121W", ModelPreset{GPUPowerLimitW: presetIntPtr(121)}},
		{"gpu_power_0W", ModelPreset{GPUPowerLimitW: presetIntPtr(0)}},
		{"thinking_255", ModelPreset{ThinkingBudgetTokens: presetIntPtr(255)}},
		{"thinking_32769", ModelPreset{ThinkingBudgetTokens: presetIntPtr(32769)}},
		{"thinking_negative", ModelPreset{ThinkingBudgetTokens: presetIntPtr(-10)}},
		{"kv_invalid_q4", ModelPreset{KVCacheCompression: "q4_0"}},
		{"kv_invalid_affine2", ModelPreset{KVCacheCompression: "affine2"}},
		{"kv_uppercase_AFFINE8", ModelPreset{KVCacheCompression: "AFFINE8"}},
		{"kv_whitespace_affine8", ModelPreset{KVCacheCompression: " affine8 "}},
		{"kv_mixed_case_Off", ModelPreset{KVCacheCompression: "Off"}},
		{"kv_spaces_only", ModelPreset{KVCacheCompression: "   "}},
	}
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			if _, _, err := ClampAndValidateModelPreset(tc.preset, vlmCaps); err == nil {
				t.Fatalf("%s: expected fail-closed error, got nil", tc.name)
			}
		})
	}

	// Non-VLM text-only managed oMLX model must reject skip_vision_encoder.
	textCaps := ApplyModelVisionCapability(
		ResolveModelPresetCapabilities(EngineOMLX, true, 24<<30, 32768, "qwen3-8b:4bit"),
		false,
	)
	if textCaps.IsVLM || textCaps.SupportsSkipVisionEncoder {
		t.Fatalf("expected non-VLM capabilities to disable skip_vision_encoder: %+v", textCaps)
	}
	if _, _, err := ClampAndValidateModelPreset(ModelPreset{
		SkipVisionEncoder: presetBoolPtr(true),
	}, textCaps); !errors.Is(err, ErrNonVLMSkipVisionEncoder) {
		t.Fatalf("non-VLM skip_vision_encoder err = %v, want ErrNonVLMSkipVisionEncoder", err)
	}

	// External / unmanaged engines must reject all writes with ErrReadOnlyEngine.
	for _, ext := range []struct {
		engine  string
		managed bool
	}{
		{EngineOMLX, false},
		{"omlx_attached", true},
		{"ollama", true},
		{"lmstudio", true},
		{"vllm", true},
	} {
		extCaps := ApplyModelVisionCapability(ResolveModelPresetCapabilities(ext.engine, ext.managed, 24<<30, 32768, "ext-model"), true)
		if !extCaps.ReadOnly || extCaps.SupportsKVCacheCompression || extCaps.SupportsSkipVisionEncoder || extCaps.SupportsGPUPowerLimit || extCaps.SupportsThinkingBudget {
			t.Fatalf("external engine %s (managed=%v) unexpectedly writable: %+v", ext.engine, ext.managed, extCaps)
		}
		if _, _, err := ClampAndValidateModelPreset(ModelPreset{
			KVCacheCompression: "affine8",
		}, extCaps); !errors.Is(err, ErrReadOnlyEngine) {
			t.Fatalf("external engine %s err = %v, want ErrReadOnlyEngine", ext.engine, err)
		}
	}

	// Managed non-oMLX engine (llama.cpp) rejects oMLX-only v2 fields fail-closed.
	llamaCaps := ResolveModelPresetCapabilities("llama.cpp", true, 24<<30, 32768, "qwen3-8b:Q4_K_M")
	for _, p := range []ModelPreset{
		{KVCacheCompression: "affine8"},
		{SkipVisionEncoder: presetBoolPtr(true)},
		{GPUPowerLimitW: presetIntPtr(45)},
		{ThinkingBudgetTokens: presetIntPtr(1024)},
	} {
		if _, _, err := ClampAndValidateModelPreset(p, llamaCaps); !errors.Is(err, ErrUnsupportedOMLXPresetField) {
			t.Fatalf("llama.cpp preset %+v err = %v, want ErrUnsupportedOMLXPresetField", p, err)
		}
	}
}

func TestOMLXModelSettingsPatchMapping(t *testing.T) {
	affine8 := BuildOMLXModelSettingsPatch(ModelPreset{
		KVCacheCompression:   "affine8",
		SkipVisionEncoder:    presetBoolPtr(true),
		GPUPowerLimitW:       presetIntPtr(45),
		ThinkingBudgetTokens: presetIntPtr(4096),
	}, false)
	if affine8["turboquant_kv_enabled"] != true ||
		affine8["turboquant_kv_scheme"] != "affine8" ||
		affine8["turboquant_kv_bits"] != 8 ||
		affine8["turboquant_skip_last"] != true ||
		affine8["skip_vision_encoder"] != true ||
		affine8["gpu_power_limit_w"] != 45 ||
		affine8["thinking_budget_enabled"] != true ||
		affine8["thinking_budget_tokens"] != 4096 {
		t.Fatalf("affine8 patch mismatch: %+v", affine8)
	}

	affine4 := BuildOMLXModelSettingsPatch(ModelPreset{KVCacheCompression: "affine4"}, false)
	if affine4["turboquant_kv_enabled"] != true ||
		affine4["turboquant_kv_scheme"] != "affine4" ||
		affine4["turboquant_kv_bits"] != 4 ||
		affine4["turboquant_skip_last"] != true {
		t.Fatalf("affine4 patch mismatch: %+v", affine4)
	}

	offPatch := BuildOMLXModelSettingsPatch(ModelPreset{KVCacheCompression: "off"}, false)
	if offPatch["turboquant_kv_enabled"] != false || len(offPatch) != 1 {
		t.Fatalf("off patch mismatch: %+v", offPatch)
	}

	clearPatch := BuildOMLXModelSettingsPatch(ModelPreset{}, true)
	encoded, err := json.Marshal(clearPatch)
	if err != nil {
		t.Fatalf("marshal clear patch: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatalf("unmarshal clear patch: %v", err)
	}
	if val, exists := decoded["gpu_power_limit_w"]; !exists || val != nil {
		t.Fatalf("expected explicit json null for gpu_power_limit_w, got %s", string(encoded))
	}
	if decoded["thinking_budget_enabled"] != false {
		t.Fatalf("expected thinking_budget_enabled=false on nil clear, got %s", string(encoded))
	}
	if decoded["turboquant_kv_enabled"] != false {
		t.Fatalf("expected turboquant_kv_enabled=false on clear, got %s", string(encoded))
	}
}

func TestOMLXPresetV2OlderOMLX422GracefulDegradation(t *testing.T) {
	stateDir := t.TempDir()
	var (
		mu             sync.Mutex
		settingsBodies []map[string]any
		loadCalls      int
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/health":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models":
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{
					{
						"id":             "qwen2.5-vl-7b:4bit",
						"loaded":         true,
						"vision":         true,
						"context_length": 32768,
					},
				},
			})
		case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings"):
			raw, _ := io.ReadAll(r.Body)
			var body map[string]any
			_ = json.Unmarshal(raw, &body)
			mu.Lock()
			settingsBodies = append(settingsBodies, body)
			mu.Unlock()
			// Simulate older oMLX (< v0.8.6) with Pydantic extra="forbid"
			// rejecting gpu_power_limit_w and thinking_budget_tokens while
			// accepting turboquant_kv_* and skip_vision_encoder.
			var errs []map[string]any
			if _, has := body["gpu_power_limit_w"]; has {
				errs = append(errs, map[string]any{
					"type": "extra_forbidden",
					"loc":  []string{"body", "gpu_power_limit_w"},
					"msg":  "Extra inputs are not permitted",
				})
			}
			if _, has := body["thinking_budget_enabled"]; has {
				errs = append(errs, map[string]any{
					"type": "extra_forbidden",
					"loc":  []string{"body", "thinking_budget_enabled"},
					"msg":  "Extra inputs are not permitted",
				})
			}
			if _, has := body["thinking_budget_tokens"]; has {
				errs = append(errs, map[string]any{
					"type": "extra_forbidden",
					"loc":  []string{"body", "thinking_budget_tokens"},
					"msg":  "Extra inputs are not permitted",
				})
			}
			if len(errs) > 0 {
				w.WriteHeader(http.StatusUnprocessableEntity)
				_ = json.NewEncoder(w).Encode(map[string]any{"detail": errs})
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/load"):
			mu.Lock()
			loadCalls++
			mu.Unlock()
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"loaded"}`))
		default:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer srv.Close()

	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            "/usr/local/bin/omlx",
		BaseURL:               srv.URL,
		TotalMemoryBytes:      24 << 30,
		MemoryGuardGB:         15,
		HotCacheMaxSize:       "1GB",
		PagedSSDCacheMaxSize:  "32GB",
		MaxConcurrentRequests: 2,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	recEvents := &recorder{}
	lib := New(Options{
		StateDirectory:    stateDir,
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		Publish:           recEvents.publish,
		RuntimeChanged:    recEvents.runtimeChanged,
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
	})

	putBody := `{
		"model_id": "qwen2.5-vl-7b:4bit",
		"apply_now": true,
		"preset": {
			"kv_cache_compression": "affine8",
			"skip_vision_encoder": true,
			"gpu_power_limit_w": 45,
			"thinking_budget_tokens": 2048
		}
	}`
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(putBody)))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 OK with graceful 422 degradation, got %d: %s", rec.Code, rec.Body.String())
	}

	var resp struct {
		OK   bool                    `json:"ok"`
		Data ModelPresetSaveResponse `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode save response: %v", err)
	}
	if !resp.OK || resp.Data.AppliedMode != "reloaded" {
		t.Fatalf("unexpected save response: %+v", resp)
	}
	wantUnsupported := []string{"gpu_power_limit_w", "thinking_budget_tokens"}
	if !slices.Equal(resp.Data.UnsupportedFields, wantUnsupported) || !slices.Equal(resp.Data.DegradedCapabilities, wantUnsupported) {
		t.Fatalf("unsupported=%v degraded=%v, want %v", resp.Data.UnsupportedFields, resp.Data.DegradedCapabilities, wantUnsupported)
	}
	if resp.Data.Preset == nil || resp.Data.Preset.KVCacheCompression != "affine8" ||
		resp.Data.Preset.SkipVisionEncoder == nil || !*resp.Data.Preset.SkipVisionEncoder ||
		resp.Data.Preset.GPUPowerLimitW != nil || resp.Data.Preset.ThinkingBudgetTokens != nil {
		t.Fatalf("expected unsupported fields stripped cleanly from response preset, got %+v", resp.Data.Preset)
	}
	if !resp.Data.LegacyPrefixCacheInvalidated || resp.Data.KVCacheCompressionNotice == "" {
		t.Fatalf("expected KV compression notice & invalidation flag, got %+v", resp.Data)
	}

	// Persisted JSON on disk must match the supported subset only.
	persisted, found, err := NewModelPresetStore(stateDir, nil).Get("qwen2.5-vl-7b:4bit")
	if err != nil || !found {
		t.Fatalf("persisted preset missing: found=%v err=%v", found, err)
	}
	if persisted.KVCacheCompression != "affine8" || persisted.SkipVisionEncoder == nil || !*persisted.SkipVisionEncoder ||
		persisted.GPUPowerLimitW != nil || persisted.ThinkingBudgetTokens != nil {
		t.Fatalf("persisted preset still contains unsupported fields: %+v", persisted)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(settingsBodies) != 2 {
		t.Fatalf("expected 2 PUT /settings calls (initial + subset retry), got %d", len(settingsBodies))
	}
	if loadCalls == 0 {
		t.Fatal("expected model load to succeed without being wedged by 422")
	}
}

func TestOMLXPresetV2Generic422PerGroupFallback(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings") {
			raw, _ := io.ReadAll(r.Body)
			var body map[string]any
			_ = json.Unmarshal(raw, &body)
			if _, hasPower := body["gpu_power_limit_w"]; hasPower {
				// Return generic non-Pydantic 422 without field loc list.
				w.WriteHeader(http.StatusUnprocessableEntity)
				_, _ = w.Write([]byte(`{"detail":"unknown field"}`))
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer srv.Close()

	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}

	report, err := backend.ApplyModelPresetV2SettingsWithDegradation(context.Background(), "qwen3-8b:4bit", &ModelPreset{
		KVCacheCompression: "affine8",
		GPUPowerLimitW:     presetIntPtr(35),
	}, nil, OMLXV2ExplicitClears{})
	if err != nil {
		t.Fatalf("ApplyModelPresetV2SettingsWithDegradation: %v", err)
	}
	if !report.Degraded ||
		!slices.Equal(report.AppliedFields, []string{"kv_cache_compression"}) ||
		!slices.Equal(report.UnsupportedFields, []string{"gpu_power_limit_w"}) {
		t.Fatalf("unexpected generic-422 fallback report: %+v", report)
	}
}

func TestOMLXPresetV2JSONBackwardsCompatibilityAndVLMHTTPGuard(t *testing.T) {
	stateDir := t.TempDir()
	// Seed a legacy v1 JSON file containing zero v0.8.9 fields.
	presetPath := ModelPresetsFilePath(stateDir)
	if err := os.MkdirAll(filepath.Dir(presetPath), 0o700); err != nil {
		t.Fatal(err)
	}
	legacyJSON := `{"version":1,"updated_at":"2026-12-20T00:00:00Z","presets":{"qwen3-8b:4bit":{"context_length":16384,"temperature":0.6,"memory_guard_gb":14}}}`
	if err := os.WriteFile(presetPath, []byte(legacyJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	loaded, found, err := NewModelPresetStore(stateDir, nil).Get("qwen3-8b:4bit")
	if err != nil || !found {
		t.Fatalf("failed reading legacy preset JSON: found=%v err=%v", found, err)
	}
	if *loaded.ContextLength != 16384 || loaded.KVCacheCompression != "" ||
		loaded.SkipVisionEncoder != nil || loaded.GPUPowerLimitW != nil || loaded.ThinkingBudgetTokens != nil {
		t.Fatalf("legacy JSON round-trip mismatch: %+v", loaded)
	}

	// HTTP non-VLM guard returns 400 non_vlm_skip_vision_encoder.
	nonVLMHandler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir:              stateDir,
		StandaloneManagedOMLX: true,
		StandaloneIsVLM:       false,
	})
	rec := httptest.NewRecorder()
	nonVLMHandler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets",
		strings.NewReader(`{"model_id":"qwen3-8b:4bit","engine":"omlx","preset":{"skip_vision_encoder":true}}`)))
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "non_vlm_skip_vision_encoder") {
		t.Fatalf("expected 400 non_vlm_skip_vision_encoder, got %d: %s", rec.Code, rec.Body.String())
	}

	// HTTP VLM accepts skip_vision_encoder and persists all 4 new fields.
	vlmHandler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir:              stateDir,
		StandaloneManagedOMLX: true,
		StandaloneIsVLM:       true,
	})
	recVLM := httptest.NewRecorder()
	vlmHandler.ServeHTTP(recVLM, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets",
		strings.NewReader(`{"model_id":"qwen2.5-vl-7b:4bit","engine":"omlx","preset":{"kv_cache_compression":"affine4","skip_vision_encoder":true,"gpu_power_limit_w":60,"thinking_budget_tokens":4096}}`)))
	if recVLM.Code != http.StatusOK {
		t.Fatalf("expected 200 OK for VLM preset, got %d: %s", recVLM.Code, recVLM.Body.String())
	}
	var saveEnv struct {
		OK   bool                    `json:"ok"`
		Data ModelPresetSaveResponse `json:"data"`
	}
	if err := json.Unmarshal(recVLM.Body.Bytes(), &saveEnv); err != nil {
		t.Fatal(err)
	}
	if !saveEnv.Data.KVCacheCompressionRequiresReload || !saveEnv.Data.LegacyPrefixCacheInvalidated {
		t.Fatalf("expected next_load reload notice flags on KV compression save: %+v", saveEnv.Data)
	}

	// GET list view must preserve both the legacy entry and the new VLM entry.
	recList := httptest.NewRecorder()
	vlmHandler.ServeHTTP(recList, httptest.NewRequest(http.MethodGet, "/v1/local-models/presets", nil))
	if recList.Code != http.StatusOK {
		t.Fatalf("GET list status=%d body=%s", recList.Code, recList.Body.String())
	}
	var listEnv struct {
		OK   bool                 `json:"ok"`
		Data ModelPresetsListView `json:"data"`
	}
	if err := json.Unmarshal(recList.Body.Bytes(), &listEnv); err != nil {
		t.Fatal(err)
	}
	if len(listEnv.Data.Presets) != 2 {
		t.Fatalf("expected 2 presets in list view, got %d", len(listEnv.Data.Presets))
	}
	if p := listEnv.Data.Presets["qwen2.5-vl-7b:4bit"]; p.KVCacheCompression != "affine4" ||
		p.SkipVisionEncoder == nil || !*p.SkipVisionEncoder ||
		p.GPUPowerLimitW == nil || *p.GPUPowerLimitW != 60 ||
		p.ThinkingBudgetTokens == nil || *p.ThinkingBudgetTokens != 4096 {
		t.Fatalf("VLM preset round-trip mismatch: %+v", p)
	}
}

func TestOMLXUpdateCheckReadOnlyAndNonLoopbackRejection(t *testing.T) {
	// Non-loopback URLs must always fail closed.
	for _, badURL := range []string{
		"http://192.168.1.25:8000",
		"https://evil.example:8000",
		"http://10.0.0.1:8000",
		"http://127.0.0.1", // missing explicit port
		"",
	} {
		if _, err := FetchOMLXUpdateCheck(context.Background(), badURL, "", nil, time.Second); err == nil {
			t.Fatalf("expected non-loopback/invalid URL %q to be rejected", badURL)
		}
	}

	// Redirect responses must never be followed.
	redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://evil.example/payload.dmg", http.StatusFound)
	}))
	defer redirectSrv.Close()
	if _, err := FetchOMLXUpdateCheck(context.Background(), redirectSrv.URL, "", nil, time.Second); err == nil {
		t.Fatal("expected redirect on update-check to fail without following")
	}

	// Valid loopback response sanitizes untrusted release URLs and compares semver strictly.
	var gotMethod string
	okSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotMethod = r.Method
		if r.URL.Path == "/admin/api/update-check" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"current_version":"v0.8.5","latest_version":"0.8.9","release_url":"https://github.com/jundot/omlx/releases/tag/v0.8.9"}`))
			return
		}
		if r.URL.Path == "/api/status" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"version":"0.8.5","custom_kernels":0}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer okSrv.Close()

	upd, err := FetchOMLXUpdateCheck(context.Background(), okSrv.URL, "secret-key", nil, time.Second)
	if err != nil {
		t.Fatalf("FetchOMLXUpdateCheck: %v", err)
	}
	if gotMethod != http.MethodGet || upd.CurrentVersion != "v0.8.5" || upd.LatestVersion != "0.8.9" || !upd.UpdateAvailable ||
		upd.ReleaseURL != "https://github.com/jundot/omlx/releases/tag/v0.8.9" {
		t.Fatalf("unexpected update-check snapshot: %+v", upd)
	}

	// Untrusted release_url must be dropped.
	parsedBadURL, err := ParseOMLXUpdateCheck([]byte(`{"current_version":"0.8.9","latest_version":"0.8.9","update_available":true,"release_url":"https://evil.example/omlx.dmg"}`), time.Now().UTC())
	if err != nil {
		t.Fatalf("ParseOMLXUpdateCheck: %v", err)
	}
	if parsedBadURL.UpdateAvailable {
		t.Fatal("expected semver equality 0.8.9 == 0.8.9 to set UpdateAvailable=false")
	}
	if parsedBadURL.ReleaseURL != "" {
		t.Fatalf("expected untrusted release_url to be stripped, got %q", parsedBadURL.ReleaseURL)
	}

	// Backend RefreshOMLXRuntimeProbe caches both /api/status and /admin/api/update-check.
	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BaseURL:          okSrv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	probe, err := backend.RefreshOMLXRuntimeProbe(context.Background())
	if err != nil {
		t.Fatalf("RefreshOMLXRuntimeProbe: %v", err)
	}
	if probe.Version != "0.8.5" || !probe.CustomKernelsReported || probe.CustomKernelsAvailable != 0 || probe.LatestVersion != "0.8.9" || !probe.UpdateAvailable {
		t.Fatalf("unexpected runtime probe: %+v", probe)
	}
}

func TestParseOMLXStatusProbeCustomKernelsMatrix(t *testing.T) {
	now := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)
	cases := []struct {
		name         string
		body         string
		wantReported bool
		wantAvail    int
	}{
		{"omitted_older_omlx", `{"version":"0.8.4"}`, false, 0},
		{"null_field", `{"version":"0.8.5","custom_kernels":null}`, false, 0},
		{"zero_int", `{"version":"0.8.9","custom_kernels":0}`, true, 0},
		{"positive_int", `{"version":"0.8.9","custom_kernels":3}`, true, 3},
		{"bool_false", `{"version":"0.8.9","custom_kernels":false}`, true, 0},
		{"bool_true", `{"version":"0.8.9","custom_kernels":true}`, true, 1},
		{"empty_map", `{"version":"0.8.9","custom_kernels":{}}`, true, 0},
		{"map_all_unavailable", `{"version":"0.8.9","custom_kernels":{"paged":{"available":false},"flash":{"available":false}}}`, true, 0},
		{"map_some_available", `{"version":"0.8.9","custom_kernels":{"paged":{"available":true},"flash":{"available":false}}}`, true, 1},
		{"empty_array", `{"version":"0.8.9","custom_kernels":[]}`, true, 0},
		{"non_empty_array", `{"version":"0.8.9","custom_kernels":["paged_attention","fused_rope"]}`, true, 2},
		{"negative_int_malformed", `{"version":"0.8.9","custom_kernels":-1}`, false, 0},
		{"float_malformed", `{"version":"0.8.9","custom_kernels":1.5}`, false, 0},
		{"nested_unknown_object_malformed", `{"version":"0.8.9","custom_kernels":{"k":{"nested":true}}}`, false, 0},
		{"map_extra_unknown_key_malformed", `{"version":"0.8.9","custom_kernels":{"k":{"available":false,"bogus":true}}}`, false, 0},
		{"map_conflicting_available_enabled_malformed", `{"version":"0.8.9","custom_kernels":{"k":{"available":true,"enabled":false}}}`, false, 0},
		{"map_conflicting_false_true_malformed", `{"version":"0.8.9","custom_kernels":{"k":{"available":false,"enabled":true}}}`, false, 0},
		{"map_matching_available_enabled_valid", `{"version":"0.8.9","custom_kernels":{"k":{"available":true,"enabled":true}}}`, true, 1},
		{"map_string_value_malformed", `{"version":"0.8.9","custom_kernels":{"k":"garbage"}}`, false, 0},
		{"map_nonbool_available_malformed", `{"version":"0.8.9","custom_kernels":{"k":{"available":"yes"}}}`, false, 0},
		{"array_null_elem_malformed", `{"version":"0.8.9","custom_kernels":[null]}`, false, 0},
		{"map_null_value_malformed", `{"version":"0.8.9","custom_kernels":{"k":null}}`, false, 0},
		{"map_null_available_malformed", `{"version":"0.8.9","custom_kernels":{"k":{"available":null}}}`, false, 0},
		{"map_null_enabled_malformed", `{"version":"0.8.9","custom_kernels":{"k":{"enabled":null}}}`, false, 0},
		{"map_true_available_null_enabled_malformed", `{"version":"0.8.9","custom_kernels":{"k":{"available":true,"enabled":null}}}`, false, 0},
		{"string_garbage_malformed", `{"version":"0.8.9","custom_kernels":"garbage"}`, false, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			snap, err := ParseOMLXStatusProbe([]byte(tc.body), now)
			if err != nil {
				t.Fatalf("ParseOMLXStatusProbe: %v", err)
			}
			if snap.CustomKernelsReported != tc.wantReported || snap.CustomKernelsAvailable != tc.wantAvail {
				t.Fatalf("got reported=%v avail=%d, want reported=%v avail=%d",
					snap.CustomKernelsReported, snap.CustomKernelsAvailable, tc.wantReported, tc.wantAvail)
			}
		})
	}
}

func TestOMLXPresetV2RejectsNonCanonicalKVAndNullSkipVisionHTTP(t *testing.T) {
	stateDir := t.TempDir()
	var upstreamCalls int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings") {
			upstreamCalls++
		}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{{"id": "qwen2.5-vl-7b:4bit", "loaded": false, "vision": true, "context_length": 32768}},
			})
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer srv.Close()

	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	lib := New(Options{
		StateDirectory:    stateDir,
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
	})
	for _, tc := range []struct {
		name string
		body string
	}{
		{"kv_padded", `{"model_id":"qwen2.5-vl-7b:4bit","apply_now":true,"preset":{"kv_cache_compression":" AFFINE8 "}}`},
		{"kv_upper", `{"model_id":"qwen2.5-vl-7b:4bit","apply_now":true,"preset":{"kv_cache_compression":"AFFINE8"}}`},
		{"kv_spaces", `{"model_id":"qwen2.5-vl-7b:4bit","apply_now":true,"preset":{"kv_cache_compression":"   "}}`},
		{"kv_null", `{"model_id":"qwen2.5-vl-7b:4bit","apply_now":true,"preset":{"kv_cache_compression":null}}`},
		{"skip_vision_null_nested", `{"model_id":"qwen2.5-vl-7b:4bit","apply_now":true,"preset":{"skip_vision_encoder":null}}`},
		{"skip_vision_null_top", `{"model_id":"qwen2.5-vl-7b:4bit","apply_now":true,"skip_vision_encoder":null}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(tc.body)))
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("%s: expected 400 Bad Request, got %d: %s", tc.name, rec.Code, rec.Body.String())
			}
		})
	}
	if upstreamCalls != 0 {
		t.Fatalf("expected 0 upstream settings calls for rejected payloads, got %d", upstreamCalls)
	}
	if _, found, err := NewModelPresetStore(stateDir, nil).Get("qwen2.5-vl-7b:4bit"); err != nil || found {
		t.Fatalf("expected nothing persisted for rejected payloads, found=%v err=%v", found, err)
	}
}

func TestOMLXPresetV2PartialPatchPreservesOmittedFieldsAndClearsTargeted(t *testing.T) {
	stateDir := t.TempDir()
	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir:              stateDir,
		StandaloneManagedOMLX: true,
		StandaloneIsVLM:       true,
	})
	modelID := "qwen2.5-vl-7b:4bit"

	// 1. Seed all legacy + v2 fields.
	recSeed := httptest.NewRecorder()
	handler.ServeHTTP(recSeed, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
		"model_id":"qwen2.5-vl-7b:4bit",
		"engine":"omlx",
		"preset":{
			"context_length":16384,
			"temperature":0.5,
			"kv_cache_compression":"affine8",
			"skip_vision_encoder":true,
			"gpu_power_limit_w":45,
			"thinking_budget_tokens":4096
		}
	}`)))
	if recSeed.Code != http.StatusOK {
		t.Fatalf("seed PUT failed: %d %s", recSeed.Code, recSeed.Body.String())
	}

	// 2. Partial patch updating ONLY gpu_power_limit_w must keep all sibling fields intact.
	recUpdate := httptest.NewRecorder()
	handler.ServeHTTP(recUpdate, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
		"model_id":"qwen2.5-vl-7b:4bit",
		"engine":"omlx",
		"preset":{"gpu_power_limit_w":75}
	}`)))
	if recUpdate.Code != http.StatusOK {
		t.Fatalf("partial update PUT failed: %d %s", recUpdate.Code, recUpdate.Body.String())
	}
	got, found, err := NewModelPresetStore(stateDir, nil).Get(modelID)
	if err != nil || !found {
		t.Fatalf("Get after partial update: found=%v err=%v", found, err)
	}
	if got.ContextLength == nil || *got.ContextLength != 16384 ||
		got.Temperature == nil || *got.Temperature != 0.5 ||
		got.KVCacheCompression != "affine8" ||
		got.SkipVisionEncoder == nil || !*got.SkipVisionEncoder ||
		got.GPUPowerLimitW == nil || *got.GPUPowerLimitW != 75 ||
		got.ThinkingBudgetTokens == nil || *got.ThinkingBudgetTokens != 4096 {
		t.Fatalf("omitted fields were clobbered on partial update: %+v", got)
	}

	// 3. Explicit null clears ONLY gpu_power_limit_w.
	recClearPower := httptest.NewRecorder()
	handler.ServeHTTP(recClearPower, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
		"model_id":"qwen2.5-vl-7b:4bit",
		"engine":"omlx",
		"preset":{"gpu_power_limit_w":null}
	}`)))
	if recClearPower.Code != http.StatusOK {
		t.Fatalf("clear gpu_power_limit_w failed: %d %s", recClearPower.Code, recClearPower.Body.String())
	}
	got, found, err = NewModelPresetStore(stateDir, nil).Get(modelID)
	if err != nil || !found {
		t.Fatalf("Get after clear gpu_power_limit_w: found=%v err=%v", found, err)
	}
	if got.GPUPowerLimitW != nil ||
		got.ContextLength == nil || *got.ContextLength != 16384 ||
		got.KVCacheCompression != "affine8" ||
		got.SkipVisionEncoder == nil || !*got.SkipVisionEncoder ||
		got.ThinkingBudgetTokens == nil || *got.ThinkingBudgetTokens != 4096 {
		t.Fatalf("explicit null cleared wrong fields: %+v", got)
	}

	// 4. Explicit "" clears ONLY kv_cache_compression.
	recClearKV := httptest.NewRecorder()
	handler.ServeHTTP(recClearKV, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
		"model_id":"qwen2.5-vl-7b:4bit",
		"engine":"omlx",
		"preset":{"kv_cache_compression":""}
	}`)))
	if recClearKV.Code != http.StatusOK {
		t.Fatalf("clear kv_cache_compression failed: %d %s", recClearKV.Code, recClearKV.Body.String())
	}
	got, found, err = NewModelPresetStore(stateDir, nil).Get(modelID)
	if err != nil || !found {
		t.Fatalf("Get after clear kv_cache_compression: found=%v err=%v", found, err)
	}
	if got.KVCacheCompression != "" ||
		got.ContextLength == nil || *got.ContextLength != 16384 ||
		got.SkipVisionEncoder == nil || !*got.SkipVisionEncoder ||
		got.ThinkingBudgetTokens == nil || *got.ThinkingBudgetTokens != 4096 {
		t.Fatalf("explicit empty kv_cache_compression cleared sibling fields: %+v", got)
	}
}

func TestOMLXPresetV2PreloadDegradationPersistsStrippedPresetToDisk(t *testing.T) {
	stateDir := t.TempDir()
	var (
		mu             sync.Mutex
		settingsBodies []map[string]any
		rejected422s   int
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{{"id": "qwen3-8b:4bit", "loaded": false, "context_length": 32768}},
			})
		case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings"):
			raw, _ := io.ReadAll(r.Body)
			var body map[string]any
			_ = json.Unmarshal(raw, &body)
			mu.Lock()
			settingsBodies = append(settingsBodies, body)
			mu.Unlock()
			var errs []map[string]any
			if _, has := body["gpu_power_limit_w"]; has {
				errs = append(errs, map[string]any{
					"type": "extra_forbidden",
					"loc":  []string{"body", "gpu_power_limit_w"},
				})
			}
			if _, has := body["thinking_budget_enabled"]; has {
				errs = append(errs, map[string]any{
					"type": "extra_forbidden",
					"loc":  []string{"body", "thinking_budget_enabled"},
				})
			}
			if len(errs) > 0 {
				mu.Lock()
				rejected422s++
				mu.Unlock()
				w.WriteHeader(http.StatusUnprocessableEntity)
				_ = json.NewEncoder(w).Encode(map[string]any{"detail": errs})
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer srv.Close()

	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	lib := New(Options{
		StateDirectory:    stateDir,
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	modelID := "qwen3-8b:4bit"
	caps := ResolveModelPresetCapabilities(EngineOMLX, true, 24<<30, 32768, modelID)
	if _, _, err := lib.PresetStore().Set(modelID, ModelPreset{
		KVCacheCompression:   "affine8",
		GPUPowerLimitW:       presetIntPtr(45),
		ThinkingBudgetTokens: presetIntPtr(2048),
	}, caps); err != nil {
		t.Fatalf("seed Set: %v", err)
	}

	// First preload triggers 422 degradation and MUST persist stripped preset to disk.
	applied, err := lib.applyModelPresetBeforeOMLXLoad(context.Background(), modelID, backend, true)
	if err != nil {
		t.Fatalf("first applyModelPresetBeforeOMLXLoad: %v", err)
	}
	if applied == nil || applied.KVCacheCompression != "affine8" || applied.GPUPowerLimitW != nil || applied.ThinkingBudgetTokens != nil {
		t.Fatalf("unexpected stripped in-memory preset: %+v", applied)
	}
	diskAfterFirst, found, err := lib.PresetStore().Get(modelID)
	if err != nil || !found {
		t.Fatalf("persisted preset after preload degradation missing: found=%v err=%v", found, err)
	}
	if diskAfterFirst.KVCacheCompression != "affine8" || diskAfterFirst.GPUPowerLimitW != nil || diskAfterFirst.ThinkingBudgetTokens != nil {
		t.Fatalf("disk preset still contains unsupported fields after preload degradation: %+v", diskAfterFirst)
	}

	// GET view exposes degraded_capabilities and unsupported_fields.
	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{StateDir: stateDir, Library: lib})
	recGet := httptest.NewRecorder()
	handler.ServeHTTP(recGet, httptest.NewRequest(http.MethodGet, "/v1/local-models/presets?model_id="+modelID, nil))
	if recGet.Code != http.StatusOK {
		t.Fatalf("GET preset failed: %d %s", recGet.Code, recGet.Body.String())
	}
	var viewEnv struct {
		OK   bool            `json:"ok"`
		Data ModelPresetView `json:"data"`
	}
	if err := json.Unmarshal(recGet.Body.Bytes(), &viewEnv); err != nil {
		t.Fatal(err)
	}
	wantDegraded := []string{"gpu_power_limit_w", "thinking_budget_tokens"}
	if !slices.Equal(viewEnv.Data.DegradedCapabilities, wantDegraded) || !slices.Equal(viewEnv.Data.UnsupportedFields, wantDegraded) {
		t.Fatalf("GET degraded=%v unsupported=%v, want %v", viewEnv.Data.DegradedCapabilities, viewEnv.Data.UnsupportedFields, wantDegraded)
	}

	// Second preload must send 0 unsupported keys and trigger 0 additional 422s.
	mu.Lock()
	callsBeforeSecond := len(settingsBodies)
	rejectedBeforeSecond := rejected422s
	mu.Unlock()

	if _, err := lib.applyModelPresetBeforeOMLXLoad(context.Background(), modelID, backend, true); err != nil {
		t.Fatalf("second applyModelPresetBeforeOMLXLoad: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if rejected422s != rejectedBeforeSecond {
		t.Fatalf("second load triggered %d extra 422 responses, want 0", rejected422s-rejectedBeforeSecond)
	}
	for _, body := range settingsBodies[callsBeforeSecond:] {
		if _, hasPower := body["gpu_power_limit_w"]; hasPower {
			t.Fatalf("second load re-sent unsupported gpu_power_limit_w: %+v", body)
		}
		if _, hasThink := body["thinking_budget_enabled"]; hasThink {
			t.Fatalf("second load re-sent unsupported thinking_budget_enabled: %+v", body)
		}
	}
}

func TestOMLXPresetV2ApplyNowUpstreamErrorsRollBackDiskAndFailClosed(t *testing.T) {
	for _, tc := range []struct {
		name       string
		statusCode int
		closeSrv   bool
	}{
		{"upstream_http_500", http.StatusInternalServerError, false},
		{"upstream_http_401", http.StatusUnauthorized, false},
		{"upstream_transport_error", 0, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stateDir := t.TempDir()
			var (
				mu         sync.Mutex
				failActive bool
				putCalls   int
			)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodGet && r.URL.Path == "/health":
					_, _ = w.Write([]byte(`{"status":"ok"}`))
				case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models":
					_ = json.NewEncoder(w).Encode(map[string]any{
						"models": []map[string]any{{"id": "qwen3-8b:4bit", "loaded": false, "context_length": 32768}},
					})
				case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings"):
					mu.Lock()
					putCalls++
					shouldFail := failActive
					mu.Unlock()
					if shouldFail {
						w.WriteHeader(tc.statusCode)
						_, _ = w.Write([]byte(`{"detail":"upstream error"}`))
						return
					}
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write([]byte(`{"status":"ok"}`))
				default:
					_, _ = w.Write([]byte(`{}`))
				}
			}))
			defer srv.Close()

			backend, err := NewOMLXBackend(OMLXConfig{
				BinaryPath:       "/usr/local/bin/omlx",
				BaseURL:          srv.URL,
				TotalMemoryBytes: 24 << 30,
			})
			if err != nil {
				t.Fatalf("NewOMLXBackend: %v", err)
			}
			lib := New(Options{
				StateDirectory:    stateDir,
				Backends:          []LocalModelBackend{backend},
				JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
				ProgressInterval:  20 * time.Millisecond,
				IdleSweepInterval: time.Hour,
			})
			t.Cleanup(lib.Close)
			lib.Refresh(context.Background())

			modelID := "qwen3-8b:4bit"
			handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{StateDir: stateDir, Library: lib})

			// Seed initial valid preset with apply_now=false.
			recSeed := httptest.NewRecorder()
			handler.ServeHTTP(recSeed, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
				"model_id":"qwen3-8b:4bit",
				"apply_now":false,
				"preset":{"kv_cache_compression":"off","gpu_power_limit_w":35}
			}`)))
			if recSeed.Code != http.StatusOK {
				t.Fatalf("seed save-only PUT failed: %d %s", recSeed.Code, recSeed.Body.String())
			}

			// Activate upstream failure mode.
			if tc.closeSrv {
				srv.Close()
			} else {
				mu.Lock()
				failActive = true
				mu.Unlock()
			}

			// 1. apply_now=true MUST fail closed (500) and roll back disk preset!
			recFail := httptest.NewRecorder()
			handler.ServeHTTP(recFail, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
				"model_id":"qwen3-8b:4bit",
				"apply_now":true,
				"preset":{"kv_cache_compression":"affine8","gpu_power_limit_w":55}
			}`)))
			if recFail.Code != http.StatusInternalServerError {
				t.Fatalf("expected 500 on apply_now upstream failure, got %d: %s", recFail.Code, recFail.Body.String())
			}
			diskAfterFail, found, err := lib.PresetStore().Get(modelID)
			if err != nil || !found {
				t.Fatalf("prior preset missing after rollback: found=%v err=%v", found, err)
			}
			if diskAfterFail.KVCacheCompression != "off" || diskAfterFail.GPUPowerLimitW == nil || *diskAfterFail.GPUPowerLimitW != 35 {
				t.Fatalf("disk preset NOT rolled back after upstream error: %+v", diskAfterFail)
			}

			// 2. apply_now=false remains save-only (200 OK, 0 upstream HTTP calls).
			mu.Lock()
			callsBeforeSaveOnly := putCalls
			mu.Unlock()
			recSaveOnly := httptest.NewRecorder()
			handler.ServeHTTP(recSaveOnly, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
				"model_id":"qwen3-8b:4bit",
				"apply_now":false,
				"preset":{"gpu_power_limit_w":50}
			}`)))
			if recSaveOnly.Code != http.StatusOK {
				t.Fatalf("expected 200 OK for apply_now=false save-only, got %d: %s", recSaveOnly.Code, recSaveOnly.Body.String())
			}
			mu.Lock()
			if putCalls != callsBeforeSaveOnly {
				t.Fatalf("apply_now=false unexpectedly issued %d upstream calls", putCalls-callsBeforeSaveOnly)
			}
			mu.Unlock()
		})
	}
}

func TestOMLXUpdateCheckCanonicalReleaseURLSanitizer(t *testing.T) {
	now := time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)
	for _, validURL := range []string{
		"https://github.com/jundot/omlx/releases",
		"https://github.com/jundot/omlx/releases/latest",
		"https://github.com/jundot/omlx/releases/tag/v0.8.9",
		"https://github.com/jundot/omlx/releases/download/v0.8.9/oMLX-0.8.9.dmg",
	} {
		body, _ := json.Marshal(map[string]any{
			"current_version": "0.8.5",
			"latest_version":  "0.8.9",
			"release_url":     validURL,
		})
		snap, err := ParseOMLXUpdateCheck(body, now)
		if err != nil {
			t.Fatalf("ParseOMLXUpdateCheck(%s): %v", validURL, err)
		}
		if snap.ReleaseURL != validURL {
			t.Fatalf("valid release_url %q sanitized to %q", validURL, snap.ReleaseURL)
		}
	}

	for _, badURL := range []string{
		"https://github.com/jundot/omlx/releases/latest?foo=1",
		"https://github.com/jundot/omlx/releases/latest?",
		"https://github.com/jundot/omlx/releases/latest#x",
		"https://github.com/jundot/omlx/issues/1",
		"https://user@github.com/jundot/omlx/releases/latest",
		"https://github.com:443/jundot/omlx/releases/latest",
		"https://github.com/jundot/omlx/releases/../issues/1",
		"https://github.com/jundot/omlx//releases/latest",
		"https://github.com/jundot/omlx/releases/%2e%2e/issues/1",
		"https://evil.com/jundot/omlx/releases/latest",
		"http://github.com/jundot/omlx/releases/latest",
	} {
		body, _ := json.Marshal(map[string]any{
			"current_version": "0.8.5",
			"latest_version":  "0.8.9",
			"release_url":     badURL,
		})
		snap, err := ParseOMLXUpdateCheck(body, now)
		if err != nil {
			t.Fatalf("ParseOMLXUpdateCheck(%s): %v", badURL, err)
		}
		if snap.ReleaseURL != "" {
			t.Fatalf("untrusted/smuggled release_url %q was NOT rejected (got %q)", badURL, snap.ReleaseURL)
		}
	}
}

func TestOMLXPresetV2ClearPresenceRejectedOnNonOMLXAndUnmanagedOMLX(t *testing.T) {
	// P1-A: Explicit clear values (kv_cache_compression:"", gpu_power_limit_w:null,
	// thinking_budget_tokens:null) MUST fail closed with 400 unsupported_preset_field
	// on BOTH managed non-oMLX models AND unmanaged oMLX models, with 0 persistence changes.
	for _, target := range []struct {
		name           string
		engine         string
		managedOMLX    bool
		modelID        string
		seedBasePreset bool
	}{
		{"managed_llamacpp", "llama.cpp", false, "qwen3-8b:Q4_K_M", true},
		{"managed_mlx", EngineMLX, false, "qwen3-8b:mlx", true},
		{"unmanaged_omlx", EngineOMLX, false, "qwen3-8b:4bit", false},
	} {
		t.Run(target.name, func(t *testing.T) {
			stateDir := t.TempDir()
			store := NewModelPresetStore(stateDir, nil)
			if target.seedBasePreset {
				baseCaps := ResolveModelPresetCapabilities(target.engine, true, 24<<30, 32768, target.modelID)
				if _, _, err := store.Set(target.modelID, ModelPreset{ContextLength: presetUint64Ptr(16384)}, baseCaps); err != nil {
					t.Fatalf("seed base preset: %v", err)
				}
			}
			handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
				StateDir:              stateDir,
				StandaloneManagedOMLX: target.managedOMLX,
			})
			for _, tc := range []struct {
				name string
				body string
			}{
				{"clear_kv_empty", `{"model_id":"` + target.modelID + `","engine":"` + target.engine + `","preset":{"kv_cache_compression":""}}`},
				{"clear_gpu_power_null", `{"model_id":"` + target.modelID + `","engine":"` + target.engine + `","preset":{"gpu_power_limit_w":null}}`},
				{"clear_thinking_null", `{"model_id":"` + target.modelID + `","engine":"` + target.engine + `","preset":{"thinking_budget_tokens":null}}`},
				{"set_skip_vision_false", `{"model_id":"` + target.modelID + `","engine":"` + target.engine + `","preset":{"skip_vision_encoder":false}}`},
			} {
				t.Run(tc.name, func(t *testing.T) {
					rec := httptest.NewRecorder()
					handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(tc.body)))
					if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "unsupported_preset_field") {
						t.Fatalf("%s/%s: expected 400 unsupported_preset_field, got %d: %s", target.name, tc.name, rec.Code, rec.Body.String())
					}
				})
			}

			// Verify 0 persistence changes occurred.
			got, found, err := store.Get(target.modelID)
			if err != nil {
				t.Fatalf("store.Get: %v", err)
			}
			if target.seedBasePreset {
				if !found || got.ContextLength == nil || *got.ContextLength != 16384 {
					t.Fatalf("base preset altered after rejected v2 clear: found=%v got=%+v", found, got)
				}
			} else if found {
				t.Fatalf("unmanaged engine unexpectedly persisted preset: %+v", got)
			}
		})
	}
}

func TestOMLXPresetV2DegradationClearsPreviouslySavedRejectedFieldAndPurgesTrackedState(t *testing.T) {
	// P1-B: If a previously saved preset already contained a field that older oMLX
	// now rejects with 422 extra_forbidden, degradation MUST clear it (NOT restore
	// the old rejected value!) on disk, in reload target, and in tracked applied state,
	// so load #2 sends 0 unsupported keys.
	stateDir := t.TempDir()
	var (
		mu             sync.Mutex
		rejectPower422 bool
		settingsBodies []map[string]any
		rejected422s   int
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{{"id": "qwen3-8b:4bit", "loaded": true, "context_length": 32768}},
			})
		case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings"):
			raw, _ := io.ReadAll(r.Body)
			var body map[string]any
			_ = json.Unmarshal(raw, &body)
			mu.Lock()
			settingsBodies = append(settingsBodies, body)
			shouldReject := rejectPower422
			mu.Unlock()
			if shouldReject {
				if _, hasPower := body["gpu_power_limit_w"]; hasPower {
					mu.Lock()
					rejected422s++
					mu.Unlock()
					w.WriteHeader(http.StatusUnprocessableEntity)
					_ = json.NewEncoder(w).Encode(map[string]any{
						"detail": []map[string]any{{
							"type": "extra_forbidden",
							"loc":  []string{"body", "gpu_power_limit_w"},
						}},
					})
					return
				}
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/load"):
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"loaded"}`))
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer srv.Close()

	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	lib := New(Options{
		StateDirectory:    stateDir,
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	modelID := "qwen3-8b:4bit"
	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{StateDir: stateDir, Library: lib})

	// Step 1: Previously saved preset has gpu_power_limit_w=45 and kv_cache_compression=off (accepted).
	recSeed := httptest.NewRecorder()
	handler.ServeHTTP(recSeed, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
		"model_id":"qwen3-8b:4bit",
		"apply_now":true,
		"preset":{"kv_cache_compression":"off","gpu_power_limit_w":45}
	}`)))
	if recSeed.Code != http.StatusOK {
		t.Fatalf("seed PUT failed: %d %s", recSeed.Code, recSeed.Body.String())
	}

	// Step 2: Older oMLX now rejects gpu_power_limit_w with 422 extra_forbidden.
	mu.Lock()
	rejectPower422 = true
	mu.Unlock()
	recDeg := httptest.NewRecorder()
	handler.ServeHTTP(recDeg, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
		"model_id":"qwen3-8b:4bit",
		"apply_now":true,
		"preset":{"kv_cache_compression":"affine8","gpu_power_limit_w":60}
	}`)))
	if recDeg.Code != http.StatusOK {
		t.Fatalf("degraded PUT failed: %d %s", recDeg.Code, recDeg.Body.String())
	}

	// Disk preset MUST have gpu_power_limit_w cleared (nil, NOT restored to 45!).
	diskPreset, found, err := lib.PresetStore().Get(modelID)
	if err != nil || !found {
		t.Fatalf("disk preset missing: found=%v err=%v", found, err)
	}
	if diskPreset.KVCacheCompression != "affine8" || diskPreset.GPUPowerLimitW != nil {
		t.Fatalf("expected gpu_power_limit_w cleared (nil, not 45) on disk, got %+v", diskPreset)
	}
	// Active loaded reload target MUST also have gpu_power_limit_w cleared.
	if active, ok := lib.PresetForRuntimeModel(modelID); !ok || active.KVCacheCompression != "affine8" || active.GPUPowerLimitW != nil {
		t.Fatalf("expected active reload target gpu_power_limit_w cleared, got ok=%v active=%+v", ok, active)
	}
	// Tracked applied state MUST have purged gpu_power_limit_w.
	if tracked, ok := backend.trackedAppliedV2Preset(modelID); !ok || tracked.KVCacheCompression != "affine8" || tracked.GPUPowerLimitW != nil {
		t.Fatalf("expected tracked applied state to purge gpu_power_limit_w, got ok=%v tracked=%+v", ok, tracked)
	}

	// Step 3: Subsequent preload sends 0 unsupported gpu_power_limit_w keys and triggers 0 extra 422s.
	mu.Lock()
	callsBeforeLoad2 := len(settingsBodies)
	rejectsBeforeLoad2 := rejected422s
	mu.Unlock()
	if _, err := lib.applyModelPresetBeforeOMLXLoad(context.Background(), modelID, backend, true); err != nil {
		t.Fatalf("load #2 applyModelPresetBeforeOMLXLoad: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if rejected422s != rejectsBeforeLoad2 {
		t.Fatalf("load #2 triggered %d extra 422s, want 0", rejected422s-rejectsBeforeLoad2)
	}
	for _, body := range settingsBodies[callsBeforeLoad2:] {
		if _, hasPower := body["gpu_power_limit_w"]; hasPower {
			t.Fatalf("load #2 re-sent rejected gpu_power_limit_w: %+v", body)
		}
	}
}

func TestOMLXPresetV2StripWriteFailureFailsClosedOnPreloadAndLoadedHTTP(t *testing.T) {
	// P1-C: Fault-injected store write errors during degraded strip persistence
	// MUST fail closed on BOTH preload and loaded-model HTTP degraded paths.
	setupServer := func() *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/health":
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"models": []map[string]any{{"id": "qwen3-8b:4bit", "loaded": true, "context_length": 32768}},
				})
			case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings"):
				raw, _ := io.ReadAll(r.Body)
				var body map[string]any
				_ = json.Unmarshal(raw, &body)
				if _, hasPower := body["gpu_power_limit_w"]; hasPower {
					w.WriteHeader(http.StatusUnprocessableEntity)
					_ = json.NewEncoder(w).Encode(map[string]any{
						"detail": []map[string]any{{
							"type": "extra_forbidden",
							"loc":  []string{"body", "gpu_power_limit_w"},
						}},
					})
					return
				}
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/load"):
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"status":"loaded"}`))
			default:
				_, _ = w.Write([]byte(`{}`))
			}
		}))
	}

	t.Run("preload_strip_write_failure_fails_closed", func(t *testing.T) {
		stateDir := t.TempDir()
		srv := setupServer()
		defer srv.Close()
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:       "/usr/local/bin/omlx",
			BaseURL:          srv.URL,
			TotalMemoryBytes: 24 << 30,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := New(Options{
			StateDirectory:    stateDir,
			Backends:          []LocalModelBackend{backend},
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
		t.Cleanup(lib.Close)
		lib.Refresh(context.Background())

		modelID := "qwen3-8b:4bit"
		caps := ResolveModelPresetCapabilities(EngineOMLX, true, 24<<30, 32768, modelID)
		store := lib.PresetStore()
		if _, _, err := store.Set(modelID, ModelPreset{
			KVCacheCompression: "affine8",
			GPUPowerLimitW:     presetIntPtr(45),
		}, caps); err != nil {
			t.Fatalf("seed Set: %v", err)
		}

		// Fault-inject disk write failure on StripUnsupportedFieldsForModel.
		store.mu.Lock()
		store.beforeWriteHook = func(ModelPresetFile) error {
			return errors.New("injected disk full during strip persist")
		}
		store.mu.Unlock()

		if _, err := lib.applyModelPresetBeforeOMLXLoad(context.Background(), modelID, backend, true); err == nil || !strings.Contains(err.Error(), "persist degraded preset") {
			t.Fatalf("applyModelPresetBeforeOMLXLoad expected fail-closed strip persist error, got %v", err)
		}
		candidate := &ModelPreset{KVCacheCompression: "affine8", GPUPowerLimitW: presetIntPtr(45)}
		if _, _, _, err := lib.applyExplicitPresetBeforeBackendLoad(context.Background(), modelID, backend, candidate, true, false, 0); err == nil || !strings.Contains(err.Error(), "persist degraded preset") {
			t.Fatalf("applyExplicitPresetBeforeBackendLoad expected fail-closed strip persist error, got %v", err)
		}
	})

	t.Run("loaded_http_strip_write_failure_returns_500_and_rolls_back", func(t *testing.T) {
		stateDir := t.TempDir()
		srv := setupServer()
		defer srv.Close()
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:       "/usr/local/bin/omlx",
			BaseURL:          srv.URL,
			TotalMemoryBytes: 24 << 30,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		lib := New(Options{
			StateDirectory:    stateDir,
			Backends:          []LocalModelBackend{backend},
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
		t.Cleanup(lib.Close)
		lib.Refresh(context.Background())

		modelID := "qwen3-8b:4bit"
		store := lib.PresetStore()
		caps := ResolveModelPresetCapabilities(EngineOMLX, true, 24<<30, 32768, modelID)
		if _, _, err := store.Set(modelID, ModelPreset{KVCacheCompression: "off"}, caps); err != nil {
			t.Fatalf("seed Set: %v", err)
		}

		// Fail ONLY the 2nd write (degraded strip persistence inside patchTx.Update);
		// allow write #1 (PatchWithTx) and write #3 (rollbackDisk).
		writeCount := 0
		store.mu.Lock()
		store.beforeWriteHook = func(ModelPresetFile) error {
			writeCount++
			if writeCount == 2 {
				return errors.New("injected disk failure on degraded strip write")
			}
			return nil
		}
		store.mu.Unlock()

		handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{StateDir: stateDir, Library: lib})
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
			"model_id":"qwen3-8b:4bit",
			"apply_now":true,
			"preset":{"kv_cache_compression":"affine8","gpu_power_limit_w":45}
		}`)))
		if rec.Code != http.StatusInternalServerError || !strings.Contains(rec.Body.String(), "persist degraded preset") {
			t.Fatalf("expected 500 persist degraded preset error, got %d: %s", rec.Code, rec.Body.String())
		}
		// Disk MUST be rolled back cleanly to prior "off".
		diskAfter, found, err := store.Get(modelID)
		if err != nil || !found || diskAfter.KVCacheCompression != "off" || diskAfter.GPUPowerLimitW != nil {
			t.Fatalf("expected disk preset rolled back to prior off, got found=%v disk=%+v err=%v", found, diskAfter, err)
		}
	})
}

func TestOMLXPresetV2PartialGroupCompensationAndRollbackFailurePropagation(t *testing.T) {
	// P1-D:
	// (a) Partial multi-group apply where group 1 succeeds and group 2 returns 500
	//     must compensate group 1 in rollbackAll and roll back disk.
	// (b) Rollback itself returning 422 or 500 must return a compound rollback /
	//     reconciliation-required error (never silently swallowed).
	for _, tc := range []struct {
		name           string
		rollbackStatus int
		wantRollback   bool
	}{
		{"partial_apply_compensates_group1_cleanly", http.StatusOK, false},
		{"rollback_returns_500_propagates_compound_error", http.StatusInternalServerError, true},
		{"rollback_returns_422_propagates_reconciliation_error", http.StatusUnprocessableEntity, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stateDir := t.TempDir()
			var (
				mu             sync.Mutex
				settingsBodies []map[string]any
				sawKVRestore   bool
			)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodGet && r.URL.Path == "/health":
					_, _ = w.Write([]byte(`{"status":"ok"}`))
				case r.Method == http.MethodGet && r.URL.Path == "/admin/api/models":
					_ = json.NewEncoder(w).Encode(map[string]any{
						"models": []map[string]any{{"id": "qwen3-8b:4bit", "loaded": true, "context_length": 32768}},
					})
				case r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings"):
					raw, _ := io.ReadAll(r.Body)
					var body map[string]any
					_ = json.Unmarshal(raw, &body)
					mu.Lock()
					settingsBodies = append(settingsBodies, body)
					mu.Unlock()

					// Combined patch with both kv + gpu_power -> generic 422 without Pydantic loc
					// so per-group probing runs: group 1 (kv) succeeds, group 2 (gpu_power) fails 500!
					_, hasKV := body["turboquant_kv_enabled"]
					_, hasPower := body["gpu_power_limit_w"]
					if hasKV && hasPower {
						w.WriteHeader(http.StatusUnprocessableEntity)
						_, _ = w.Write([]byte(`{"detail":"combined schema rejected"}`))
						return
					}
					if hasPower {
						w.WriteHeader(http.StatusInternalServerError)
						_, _ = w.Write([]byte(`{"error":"gpu_power_limit_w apply crashed"}`))
						return
					}
					if hasKV {
						// Forward apply sends turboquant_kv_enabled=true; compensation sends false!
						if enabled, _ := body["turboquant_kv_enabled"].(bool); !enabled {
							mu.Lock()
							sawKVRestore = true
							mu.Unlock()
							if tc.rollbackStatus == http.StatusUnprocessableEntity {
								w.WriteHeader(http.StatusUnprocessableEntity)
								_ = json.NewEncoder(w).Encode(map[string]any{
									"detail": []map[string]any{{
										"type": "extra_forbidden",
										"loc":  []string{"body", "turboquant_kv_enabled"},
									}},
								})
								return
							}
							w.WriteHeader(tc.rollbackStatus)
							_, _ = w.Write([]byte(`{"status":"rollback"}`))
							return
						}
						w.WriteHeader(http.StatusOK)
						_, _ = w.Write([]byte(`{"status":"ok"}`))
						return
					}
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write([]byte(`{"status":"ok"}`))
				default:
					_, _ = w.Write([]byte(`{}`))
				}
			}))
			defer srv.Close()

			backend, err := NewOMLXBackend(OMLXConfig{
				BinaryPath:       "/usr/local/bin/omlx",
				BaseURL:          srv.URL,
				TotalMemoryBytes: 24 << 30,
			})
			if err != nil {
				t.Fatalf("NewOMLXBackend: %v", err)
			}
			lib := New(Options{
				StateDirectory:    stateDir,
				Backends:          []LocalModelBackend{backend},
				JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
				ProgressInterval:  20 * time.Millisecond,
				IdleSweepInterval: time.Hour,
			})
			t.Cleanup(lib.Close)
			lib.Refresh(context.Background())

			handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{StateDir: stateDir, Library: lib})
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(`{
				"model_id":"qwen3-8b:4bit",
				"apply_now":true,
				"preset":{"kv_cache_compression":"affine8","gpu_power_limit_w":55}
			}`)))
			if rec.Code != http.StatusInternalServerError {
				t.Fatalf("expected 500 on partial group failure, got %d: %s", rec.Code, rec.Body.String())
			}

			mu.Lock()
			compensated := sawKVRestore
			mu.Unlock()
			if !compensated {
				t.Fatalf("expected rollbackAll to compensate partially applied kv_cache_compression group, calls=%+v", settingsBodies)
			}
			if tc.wantRollback {
				if !strings.Contains(rec.Body.String(), "rollback failed") || !strings.Contains(rec.Body.String(), "reconciliation required") {
					t.Fatalf("expected compound rollback/reconciliation error, got: %s", rec.Body.String())
				}
			}

			// Disk must always be rolled back cleanly to empty/prior state.
			if _, found, err := lib.PresetStore().Get("qwen3-8b:4bit"); err != nil || found {
				t.Fatalf("expected disk preset rolled back cleanly, found=%v err=%v", found, err)
			}
		})
	}
}

func TestOMLXPresetV2DegradedCapabilitiesClearedOnSuccessAndGenerationBump(t *testing.T) {
	// P2-B:
	// (a) After a field fails with 422, a later successful apply clears it from DegradedPresetCapabilities.
	// (b) A backend process generation bump clears stale degradedFields immediately.
	var (
		mu          sync.Mutex
		rejectPower bool
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut && strings.HasSuffix(r.URL.Path, "/settings") {
			raw, _ := io.ReadAll(r.Body)
			var body map[string]any
			_ = json.Unmarshal(raw, &body)
			mu.Lock()
			reject := rejectPower
			mu.Unlock()
			if reject {
				if _, has := body["gpu_power_limit_w"]; has {
					w.WriteHeader(http.StatusUnprocessableEntity)
					_ = json.NewEncoder(w).Encode(map[string]any{
						"detail": []map[string]any{{
							"type": "extra_forbidden",
							"loc":  []string{"body", "gpu_power_limit_w"},
						}},
					})
					return
				}
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer srv.Close()

	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:       "/usr/local/bin/omlx",
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}

	// (a) 422 records gpu_power_limit_w as degraded, then later 200 clears it.
	mu.Lock()
	rejectPower = true
	mu.Unlock()
	rep1, err := backend.ApplyModelPresetV2SettingsWithDegradation(context.Background(), "qwen3-8b:4bit", &ModelPreset{
		KVCacheCompression: "affine8",
		GPUPowerLimitW:     presetIntPtr(45),
	}, nil, OMLXV2ExplicitClears{})
	if err != nil || !rep1.Degraded {
		t.Fatalf("expected degraded report on 422, got rep=%+v err=%v", rep1, err)
	}
	if got := backend.DegradedPresetCapabilities(); !slices.Equal(got, []string{"gpu_power_limit_w"}) {
		t.Fatalf("DegradedPresetCapabilities after 422 = %v, want [gpu_power_limit_w]", got)
	}

	mu.Lock()
	rejectPower = false
	mu.Unlock()
	rep2, err := backend.ApplyModelPresetV2SettingsWithDegradation(context.Background(), "qwen3-8b:4bit", &ModelPreset{
		KVCacheCompression: "affine8",
		GPUPowerLimitW:     presetIntPtr(45),
	}, nil, OMLXV2ExplicitClears{})
	if err != nil || rep2.Degraded {
		t.Fatalf("expected clean 200 apply after upgrade, got rep=%+v err=%v", rep2, err)
	}
	if got := backend.DegradedPresetCapabilities(); len(got) != 0 {
		t.Fatalf("expected DegradedPresetCapabilities cleared after successful apply, got %v", got)
	}

	// (b) Trigger 422 again, then bump backend generation -> stale degradedFields cleared immediately.
	mu.Lock()
	rejectPower = true
	mu.Unlock()
	if _, err := backend.ApplyModelPresetV2SettingsWithDegradation(context.Background(), "qwen3-8b:4bit", &ModelPreset{
		GPUPowerLimitW: presetIntPtr(50),
	}, nil, OMLXV2ExplicitClears{}); err != nil {
		t.Fatalf("re-trigger 422: %v", err)
	}
	if got := backend.DegradedPresetCapabilities(); !slices.Equal(got, []string{"gpu_power_limit_w"}) {
		t.Fatalf("expected degraded token present before generation bump, got %v", got)
	}
	backend.mu.Lock()
	backend.processGeneration++
	backend.mu.Unlock()
	if got := backend.DegradedPresetCapabilities(); len(got) != 0 {
		t.Fatalf("expected stale degradedFields cleared after backend generation bump, got %v", got)
	}
}
