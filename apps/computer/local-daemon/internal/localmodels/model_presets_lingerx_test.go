package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func presetUint64Ptr(v uint64) *uint64    { return &v }
func presetFloat64Ptr(v float64) *float64 { return &v }
func presetIntPtr(v int) *int             { return &v }

func TestModelPresetStoreAtomicPersistenceAndPermissions(t *testing.T) {
	stateDir := t.TempDir()
	store := NewModelPresetStore(stateDir, func() time.Time {
		return time.Date(2026, 12, 24, 10, 0, 0, 0, time.UTC)
	})
	caps := ResolveModelPresetCapabilities(EngineOMLX, true, 24<<30, 65536, "qwen3-8b:4bit")
	saved, clamped, err := store.Set("qwen3-8b:4bit", ModelPreset{
		ContextLength:        presetUint64Ptr(32768),
		Temperature:          presetFloat64Ptr(0.65),
		MaxTokens:            presetUint64Ptr(4096),
		MemoryGuardGB:        presetIntPtr(12),
		HotCacheMaxSize:      "2GB",
		PagedSSDCacheMaxSize: "16GB",
	}, caps)
	if err != nil {
		t.Fatalf("Set: %v", err)
	}
	if len(clamped) != 0 {
		t.Fatalf("unexpected clamped fields: %v", clamped)
	}
	if saved.MemoryGuardGB == nil || *saved.MemoryGuardGB != 12 || saved.HotCacheMaxSize != "2GB" || saved.PagedSSDCacheMaxSize != "16GB" {
		t.Fatalf("saved preset mismatch: %+v", saved)
	}

	path := store.Path()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat presets file: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("presets file mode = %o, want 0600", info.Mode().Perm())
	}

	// Re-open with a fresh store instance to confirm disk persistence.
	reloaded, ok, err := NewModelPresetStore(stateDir, nil).Get("qwen3-8b:4bit")
	if err != nil || !ok {
		t.Fatalf("Get reloaded: ok=%v err=%v", ok, err)
	}
	if reloaded.ContextLength == nil || *reloaded.ContextLength != 32768 || reloaded.Temperature == nil || *reloaded.Temperature != 0.65 {
		t.Fatalf("reloaded preset mismatch: %+v", reloaded)
	}

	// Delete removes the entry cleanly.
	deleted, err := store.Delete("qwen3-8b:4bit")
	if err != nil || !deleted {
		t.Fatalf("Delete: deleted=%v err=%v", deleted, err)
	}
	if _, exists, err := store.Get("qwen3-8b:4bit"); err != nil || exists {
		t.Fatalf("expected deleted preset to be absent, exists=%v err=%v", exists, err)
	}
}

func TestModelPresetStoreRejectsSymlinkAndSupportsConcurrentAccess(t *testing.T) {
	if runtime.GOOS != "windows" {
		stateDir := t.TempDir()
		target := filepath.Join(t.TempDir(), "outside.json")
		if err := os.WriteFile(target, []byte(`{"version":1,"presets":{}}`), 0o600); err != nil {
			t.Fatal(err)
		}
		presetPath := ModelPresetsFilePath(stateDir)
		if err := os.MkdirAll(filepath.Dir(presetPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, presetPath); err != nil {
			t.Fatal(err)
		}
		store := NewModelPresetStore(stateDir, nil)
		if _, _, err := store.Get("qwen3-4b:4bit"); err == nil {
			t.Fatal("expected symlink presets file to be rejected on Get")
		}
	}

	stateDir := t.TempDir()
	store := NewModelPresetStore(stateDir, nil)
	caps := ResolveModelPresetCapabilities("llama.cpp", true, 24<<30, 65536, "qwen3-4b:Q4_K_M")
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			ctxLen := uint64(8192 + idx*1024)
			if _, _, err := store.Set("qwen3-4b:Q4_K_M", ModelPreset{
				ContextLength: &ctxLen,
				Temperature:   presetFloat64Ptr(0.5),
			}, caps); err != nil {
				t.Errorf("concurrent Set(%d): %v", idx, err)
			}
			if _, _, err := store.Get("qwen3-4b:Q4_K_M"); err != nil {
				t.Errorf("concurrent Get(%d): %v", idx, err)
			}
		}(i)
	}
	wg.Wait()
}

func TestClampAndValidateModelPresetBoundsAndEngineMatrix(t *testing.T) {
	// 1. Managed oMLX on 24 GiB host clamps extreme values safely.
	omlxCaps := ResolveModelPresetCapabilities(EngineOMLX, true, 24<<30, 32768, "qwen3-8b:4bit")
	if !omlxCaps.SupportsMemoryGuard || !omlxCaps.SupportsHotCache || !omlxCaps.SupportsSSDCache || omlxCaps.ReadOnly {
		t.Fatalf("managed oMLX capabilities unexpected: %+v", omlxCaps)
	}
	clampedPreset, clampedFields, err := ClampAndValidateModelPreset(ModelPreset{
		ContextLength:        presetUint64Ptr(999999),
		Temperature:          presetFloat64Ptr(9.5),
		MaxTokens:            presetUint64Ptr(999999),
		MemoryGuardGB:        presetIntPtr(999),
		HotCacheMaxSize:      "64GB",
		PagedSSDCacheMaxSize: "9999GB",
	}, omlxCaps)
	if err != nil {
		t.Fatalf("ClampAndValidateModelPreset(omlx): %v", err)
	}
	if *clampedPreset.ContextLength != 32768 {
		t.Fatalf("ContextLength = %d, want 32768", *clampedPreset.ContextLength)
	}
	if *clampedPreset.Temperature != 2.0 {
		t.Fatalf("Temperature = %v, want 2.0", *clampedPreset.Temperature)
	}
	if *clampedPreset.MaxTokens != 32768 {
		t.Fatalf("MaxTokens = %d, want 32768", *clampedPreset.MaxTokens)
	}
	if *clampedPreset.MemoryGuardGB != 20 {
		t.Fatalf("MemoryGuardGB = %d, want 20 (24GiB - 4GiB)", *clampedPreset.MemoryGuardGB)
	}
	if clampedPreset.HotCacheMaxSize != "10GB" {
		t.Fatalf("HotCacheMaxSize = %q, want 10GB", clampedPreset.HotCacheMaxSize)
	}
	if clampedPreset.PagedSSDCacheMaxSize != "256GB" {
		t.Fatalf("PagedSSDCacheMaxSize = %q, want 256GB", clampedPreset.PagedSSDCacheMaxSize)
	}
	for _, wantField := range []string{"context_length", "temperature", "max_tokens", "memory_guard_gb", "hot_cache_max_size", "paged_ssd_cache_max_size"} {
		if !slices.Contains(clampedFields, wantField) {
			t.Fatalf("expected %q in clampedFields %v", wantField, clampedFields)
		}
	}

	// Non-finite temperature and invalid cache strings are rejected.
	if _, _, err := ClampAndValidateModelPreset(ModelPreset{Temperature: presetFloat64Ptr(math.NaN())}, omlxCaps); err == nil {
		t.Fatal("expected NaN temperature to fail validation")
	}
	if _, _, err := ClampAndValidateModelPreset(ModelPreset{HotCacheMaxSize: "1GB;rm -rf /"}, omlxCaps); err == nil {
		t.Fatal("expected malformed cache size to fail validation")
	}

	// 2. Managed llama.cpp / PolyStrata / MLX accept common params only and strip KV/memory fields.
	for _, engine := range []string{"llama.cpp", "polystrata", EngineMLX} {
		caps := ResolveModelPresetCapabilities(engine, true, 24<<30, 65536, "qwen3-4b:Q4_K_M")
		if caps.ReadOnly || !caps.SupportsCommonParams {
			t.Fatalf("managed %s should support common params: %+v", engine, caps)
		}
		if caps.SupportsMemoryGuard || caps.SupportsHotCache || caps.SupportsSSDCache {
			t.Fatalf("managed %s must not expose oMLX memory/KV cache controls: %+v", engine, caps)
		}
		got, _, err := ClampAndValidateModelPreset(ModelPreset{
			ContextLength:        presetUint64Ptr(16384),
			Temperature:          presetFloat64Ptr(0.3),
			MaxTokens:            presetUint64Ptr(2048),
			MemoryGuardGB:        presetIntPtr(10),
			HotCacheMaxSize:      "2GB",
			PagedSSDCacheMaxSize: "16GB",
		}, caps)
		if err != nil {
			t.Fatalf("ClampAndValidateModelPreset(%s): %v", engine, err)
		}
		if got.MemoryGuardGB != nil || got.HotCacheMaxSize != "" || got.PagedSSDCacheMaxSize != "" {
			t.Fatalf("managed %s must strip unsupported memory/KV fields: %+v", engine, got)
		}
		if *got.ContextLength != 16384 || *got.Temperature != 0.3 || *got.MaxTokens != 2048 {
			t.Fatalf("managed %s lost common fields: %+v", engine, got)
		}
	}

	// 3. External read-only engines return read-only matrix + reference config and reject writes.
	for _, tc := range []struct {
		engine  string
		managed bool
		expect  string
	}{
		{"ollama", false, "PARAMETER num_ctx"},
		{"lmstudio", false, "lms load"},
		{"vllm", false, "vllm serve"},
		{EngineOMLX, false, "omlx serve"},
	} {
		caps := ResolveModelPresetCapabilities(tc.engine, tc.managed, 24<<30, 32768, "qwen3-8b")
		if !caps.ReadOnly || caps.Managed || caps.SupportsCommonParams || caps.SupportsMemoryGuard {
			t.Fatalf("external %s should be strictly read-only: %+v", tc.engine, caps)
		}
		if !strings.Contains(caps.ReferenceConfig, tc.expect) {
			t.Fatalf("external %s reference config = %q, want substring %q", tc.engine, caps.ReferenceConfig, tc.expect)
		}
		if _, _, err := ClampAndValidateModelPreset(ModelPreset{ContextLength: presetUint64Ptr(8192)}, caps); !errors.Is(err, ErrReadOnlyEngine) {
			t.Fatalf("external %s write err = %v, want ErrReadOnlyEngine", tc.engine, err)
		}
	}
}

func TestSyncLocalPiProfileAppliesSavedPresetContextAndMaxTokens(t *testing.T) {
	stateDir := t.TempDir()
	store := NewModelPresetStore(stateDir, nil)
	caps := ResolveModelPresetCapabilities("llama.cpp", true, 24<<30, 65536, "qwen3-4b:Q4_K_M")
	if _, _, err := store.Set("qwen3-4b:Q4_K_M", ModelPreset{
		ContextLength: presetUint64Ptr(16384),
		Temperature:   presetFloat64Ptr(0.4),
		MaxTokens:     presetUint64Ptr(3072),
	}, caps); err != nil {
		t.Fatalf("Set preset: %v", err)
	}

	spec := DirectPiModelSpec{
		Provider:      "localmodels-lib-qwen3-4b",
		Model:         "qwen3-4b-served",
		ModelID:       "qwen3-4b:Q4_K_M",
		PiModel:       "localmodels-lib-qwen3-4b/qwen3-4b-served",
		Name:          "Qwen3 4B",
		API:           "openai-completions",
		BaseURL:       "http://127.0.0.1:18080/v1",
		ContextTokens: 65536,
		Engine:        "llama.cpp",
	}
	piDir, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, spec.PiModel)
	if err != nil {
		t.Fatalf("SyncLocalPiProfile: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(piDir, "models.json"))
	if err != nil {
		t.Fatalf("read models.json: %v", err)
	}
	var modelsDoc piModelsFile
	if err := json.Unmarshal(raw, &modelsDoc); err != nil {
		t.Fatalf("parse models.json: %v", err)
	}
	entry := modelsDoc.Providers[spec.Provider]
	if len(entry.Models) != 1 {
		t.Fatalf("expected 1 model in models.json, got %+v", entry.Models)
	}
	if entry.Models[0].ContextWindow != 16384 {
		t.Fatalf("models.json contextWindow = %d, want 16384", entry.Models[0].ContextWindow)
	}
	if entry.Models[0].MaxTokens != 3072 {
		t.Fatalf("models.json maxTokens = %d, want 3072", entry.Models[0].MaxTokens)
	}
}

func TestOMLXApplyPresetBeforeLoadPreStartAndRestartRollback(t *testing.T) {
	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            "/usr/local/bin/omlx",
		BaseURL:               "http://127.0.0.1:18000",
		TotalMemoryBytes:      24 << 30,
		MemoryGuardGB:         15,
		HotCacheMaxSize:       "1GB",
		PagedSSDCacheMaxSize:  "32GB",
		MaxConcurrentRequests: 2,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}

	// Pre-start (process not running): updates config in place without restart.
	if err := backend.ApplyPresetBeforeLoad(context.Background(), nil, ModelPreset{
		ContextLength:        presetUint64Ptr(24576),
		MemoryGuardGB:        presetIntPtr(12),
		HotCacheMaxSize:      "2GB",
		PagedSSDCacheMaxSize: "16GB",
	}, true); err != nil {
		t.Fatalf("ApplyPresetBeforeLoad pre-start: %v", err)
	}
	cur := backend.CurrentRestartTuning()
	if cur.MemoryGuardGB != 12 || cur.HotCacheMaxSize != "2GB" || cur.PagedSSDCacheMaxSize != "16GB" || cur.MaxContextTokens != 24576 {
		t.Fatalf("unexpected tuning after pre-start preset apply: %+v", cur)
	}

	// Running process with PagedSSDCacheMaxSize patch + rollback on health failure.
	ssdNext := "48GB"
	var started []OMLXConfig
	err = backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
		PagedSSDCacheMaxSize: &ssdNext,
	}, OMLXRestartTuningOptions{
		ActiveRequests: func(context.Context) (int, error) { return 0, nil },
		StopFn:         func(context.Context) error { return nil },
		StartFn: func(_ context.Context, cfg OMLXConfig, _ map[string]string) error {
			started = append(started, cfg)
			return nil
		},
		HealthFn: func(context.Context) bool { return false },
	})
	if err == nil {
		t.Fatal("expected restart tuning to fail and roll back when health check fails")
	}
	if len(started) != 2 || started[0].PagedSSDCacheMaxSize != "48GB" || started[1].PagedSSDCacheMaxSize != "16GB" {
		t.Fatalf("expected rollback from 48GB to 16GB, starts=%+v", started)
	}
	if got := backend.CurrentRestartTuning().PagedSSDCacheMaxSize; got != "16GB" {
		t.Fatalf("PagedSSDCacheMaxSize after rollback = %q, want 16GB", got)
	}
}

func TestModelPresetsHTTPHandlerAndUnifiedMux(t *testing.T) {
	stateDir := t.TempDir()
	presetsHandler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
	})
	mux := NewUnifiedLocalModelsControlHandler(
		NewLocalModelsControlHTTPHandler(EngineLogsOptions{}),
		NewModelStorageHTTPHandler(ModelStorageOptions{}),
		presetsHandler,
	)

	// 1. PUT unloaded oMLX model preset.
	putBody := `{"model_id":"qwen3-8b:4bit","engine":"omlx","managed":true,"apply_now":false,"preset":{"context_length":16384,"temperature":0.5,"max_tokens":4096,"memory_guard_gb":11,"hot_cache_max_size":"2GB","paged_ssd_cache_max_size":"16GB"}}`
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", bytes.NewBufferString(putBody)))
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT presets = %d: %s", rec.Code, rec.Body.String())
	}
	var saveEnv struct {
		OK   bool                    `json:"ok"`
		Data ModelPresetSaveResponse `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &saveEnv); err != nil || !saveEnv.OK {
		t.Fatalf("decode save response: err=%v body=%s", err, rec.Body.String())
	}
	if !saveEnv.Data.HasCustomPreset || saveEnv.Data.AppliedMode != "next_load" || !saveEnv.Data.Capabilities.SupportsMemoryGuard {
		t.Fatalf("unexpected save data: %+v", saveEnv.Data)
	}

	// 2. GET returns saved preset and survives across requests.
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/local-models/presets?model_id=qwen3-8b:4bit&engine=omlx&managed=true", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET preset = %d: %s", rec.Code, rec.Body.String())
	}
	var getEnv struct {
		OK   bool            `json:"ok"`
		Data ModelPresetView `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &getEnv); err != nil || !getEnv.OK {
		t.Fatalf("decode get response: err=%v body=%s", err, rec.Body.String())
	}
	if getEnv.Data.Effective.MemoryGuardGB == nil || *getEnv.Data.Effective.MemoryGuardGB != 11 {
		t.Fatalf("GET effective memory_guard_gb mismatch: %+v", getEnv.Data.Effective)
	}

	// 3. External read-only engine rejects PUT cleanly.
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", bytes.NewBufferString(`{"model_id":"llama3:latest","engine":"ollama","managed":false,"preset":{"context_length":8192}}`)))
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "read_only_engine") {
		t.Fatalf("expected 400 read_only_engine for ollama, got %d: %s", rec.Code, rec.Body.String())
	}

	// 4. DELETE restores defaults.
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/v1/local-models/presets?model_id=qwen3-8b:4bit&engine=omlx&managed=true", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("DELETE preset = %d: %s", rec.Code, rec.Body.String())
	}
	var delEnv struct {
		OK   bool                      `json:"ok"`
		Data ModelPresetDeleteResponse `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &delEnv); err != nil || !delEnv.OK || !delEnv.Data.Deleted {
		t.Fatalf("decode delete response: err=%v data=%+v", err, delEnv)
	}
}

func TestLibraryLoadAppliesSavedOMLXPresetAutomatically(t *testing.T) {
	stateDir := t.TempDir()
	var loadedCount int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"qwen3-8b-4bit"}]}`))
		case r.URL.Path == "/admin/api/models":
			w.Header().Set("Content-Type", "application/json")
			loadedFlag := loadedCount > 0
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{{
					"id":      "qwen3-8b-4bit",
					"loaded":  loadedFlag,
					"context": 65536,
				}},
			})
		case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
			loadedCount++
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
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

	record := &recorder{}
	lib := New(Options{
		StateDirectory:    stateDir,
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		Publish:           record.publish,
		RuntimeChanged:    record.runtimeChanged,
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	snap := lib.Snapshot()
	if snap == nil || len(snap.Models) == 0 {
		t.Fatalf("expected oMLX model in snapshot, got %+v", snap)
	}
	modelID := snap.Models[0].ID

	// Save a preset while the model is still idle (unloaded).
	caps := ResolveModelPresetCapabilities(EngineOMLX, true, 24<<30, 65536, modelID)
	if _, _, err := lib.PresetStore().Set(modelID, ModelPreset{
		ContextLength:        presetUint64Ptr(16384),
		MemoryGuardGB:        presetIntPtr(11),
		HotCacheMaxSize:      "2GB",
		PagedSSDCacheMaxSize: "16GB",
	}, caps); err != nil {
		t.Fatalf("save preset: %v", err)
	}

	// Pre-load hook applies saved preset automatically when Act(ActionLoad) runs.
	if err := lib.applyModelPresetBeforeOMLXLoad(context.Background(), modelID, backend, true); err != nil {
		t.Fatalf("applyModelPresetBeforeOMLXLoad: %v", err)
	}
	tuning := backend.CurrentRestartTuning()
	if tuning.MemoryGuardGB != 11 || tuning.HotCacheMaxSize != "2GB" || tuning.PagedSSDCacheMaxSize != "16GB" || tuning.MaxContextTokens != 16384 {
		t.Fatalf("expected auto-applied preset on backend before load, got %+v", tuning)
	}
}
