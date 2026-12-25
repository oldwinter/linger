package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func presetUint64Ptr(v uint64) *uint64    { return &v }
func presetFloat64Ptr(v float64) *float64 { return &v }
func presetIntPtr(v int) *int             { return &v }
func presetBoolPtr(v bool) *bool          { return &v }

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

	reloaded, ok, err := NewModelPresetStore(stateDir, nil).Get("qwen3-8b:4bit")
	if err != nil || !ok {
		t.Fatalf("Get reloaded: ok=%v err=%v", ok, err)
	}
	if reloaded.ContextLength == nil || *reloaded.ContextLength != 32768 || reloaded.Temperature == nil || *reloaded.Temperature != 0.65 {
		t.Fatalf("reloaded preset mismatch: %+v", reloaded)
	}

	deleted, err := store.Delete("qwen3-8b:4bit")
	if err != nil || !deleted {
		t.Fatalf("Delete: deleted=%v err=%v", deleted, err)
	}
	if _, exists, err := store.Get("qwen3-8b:4bit"); err != nil || exists {
		t.Fatalf("expected deleted preset to be absent, exists=%v err=%v", exists, err)
	}
}

func TestModelPresetStoreRejectsSymlinkAndSupports20WayConcurrentHTTPPuts(t *testing.T) {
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

	// Regression for P1 #1: 20 concurrent PUTs for 20 distinct model IDs via
	// the HTTP handler must all return 200 and all 20 must survive on disk.
	stateDir := t.TempDir()
	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir:              stateDir,
		StandaloneManagedOMLX: true,
	})
	const total = 20
	var wg sync.WaitGroup
	errs := make(chan error, total)
	for i := 0; i < total; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			id := fmt.Sprintf("model-%02d:4bit", idx)
			body := fmt.Sprintf(`{"model_id":%q,"engine":"omlx","preset":{"context_length":%d,"temperature":0.5}}`, id, 8192+idx*512)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(body)))
			if rec.Code != http.StatusOK {
				errs <- fmt.Errorf("PUT %s status=%d body=%s", id, rec.Code, rec.Body.String())
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}

	doc, err := NewModelPresetStore(stateDir, nil).List()
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(doc.Presets) != total {
		t.Fatalf("persisted preset count = %d, want %d (concurrent writes lost)", len(doc.Presets), total)
	}

	// Per-key rollback for model A must NEVER overwrite concurrent writes to model B.
	store := NewModelPresetStore(stateDir, nil)
	caps := ResolveModelPresetCapabilities("llama.cpp", true, 24<<30, 65536, "model-a:Q4_K_M")
	if _, _, err := store.Set("model-a:Q4_K_M", ModelPreset{ContextLength: presetUint64Ptr(8192)}, caps); err != nil {
		t.Fatal(err)
	}
	_, _, rollbackA, err := store.SetWithRollback("model-a:Q4_K_M", ModelPreset{ContextLength: presetUint64Ptr(16384)}, caps)
	if err != nil {
		t.Fatal(err)
	}
	// Concurrently write model-b before model-a rolls back.
	if _, _, err := store.Set("model-b:Q4_K_M", ModelPreset{ContextLength: presetUint64Ptr(24576)}, caps); err != nil {
		t.Fatal(err)
	}
	if err := rollbackA(); err != nil {
		t.Fatalf("rollbackA: %v", err)
	}
	gotA, okA, err := store.Get("model-a:Q4_K_M")
	if err != nil || !okA || *gotA.ContextLength != 8192 {
		t.Fatalf("expected model-a rolled back to 8192, got ok=%v preset=%+v err=%v", okA, gotA, err)
	}
	gotB, okB, err := store.Get("model-b:Q4_K_M")
	if err != nil || !okB || *gotB.ContextLength != 24576 {
		t.Fatalf("expected concurrent model-b=24576 preserved after rollbackA, got ok=%v preset=%+v err=%v", okB, gotB, err)
	}
}

func TestModelPresetStoreRejectsWriteExceeding512KiBAndPreservesPriorFile(t *testing.T) {
	// Regression for P2 #11: writing past 512 KiB must fail cleanly and leave
	// the previously committed readable file intact.
	stateDir := t.TempDir()
	store := NewModelPresetStore(stateDir, nil)
	caps := ResolveModelPresetCapabilities("llama.cpp", true, 24<<30, 65536, "seed-model:Q4_K_M")
	if _, _, err := store.Set("seed-model:Q4_K_M", ModelPreset{
		ContextLength: presetUint64Ptr(16384),
		Temperature:   presetFloat64Ptr(0.5),
		MaxTokens:     presetUint64Ptr(2048),
	}, caps); err != nil {
		t.Fatalf("seed Set: %v", err)
	}

	// Build a single oversized document directly via writeLocked to exercise the
	// exact 512 KiB write ceiling without writing thousands of temp files.
	store.mu.Lock()
	bigDoc := ModelPresetFile{
		Version: ModelPresetsSchemaVersion,
		Presets: make(map[string]ModelPreset, 4000),
	}
	for i := 0; i < 4000; i++ {
		bigDoc.Presets[fmt.Sprintf("very-long-model-identifier-for-size-limit-check-%05d:Q4_K_M", i)] = ModelPreset{
			ContextLength:        presetUint64Ptr(32768),
			Temperature:          presetFloat64Ptr(0.7),
			MaxTokens:            presetUint64Ptr(4096),
			MemoryGuardGB:        presetIntPtr(12),
			HotCacheMaxSize:      "2GB",
			PagedSSDCacheMaxSize: "16GB",
			UpdatedAt:            "2026-12-24T12:00:00.000000000Z",
		}
	}
	writeErr := store.writeLocked(bigDoc)
	store.mu.Unlock()
	if !errors.Is(writeErr, ErrModelPresetsTooLarge) {
		t.Fatalf("writeLocked oversized err = %v, want ErrModelPresetsTooLarge", writeErr)
	}

	// Previous readable file must remain intact and readable.
	got, ok, err := store.Get("seed-model:Q4_K_M")
	if err != nil || !ok || *got.ContextLength != 16384 {
		t.Fatalf("previous preset corrupted after rejected oversized write: ok=%v got=%+v err=%v", ok, got, err)
	}
}

func TestClampAndValidateModelPresetBoundsAndEngineMatrix(t *testing.T) {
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
	if *clampedPreset.ContextLength != 32768 || *clampedPreset.Temperature != 2.0 || *clampedPreset.MaxTokens != 32768 ||
		*clampedPreset.MemoryGuardGB != 20 || clampedPreset.HotCacheMaxSize != "10GB" || clampedPreset.PagedSSDCacheMaxSize != "256GB" {
		t.Fatalf("unexpected clamped preset: %+v", clampedPreset)
	}
	for _, wantField := range []string{"context_length", "temperature", "max_tokens", "memory_guard_gb", "hot_cache_max_size", "paged_ssd_cache_max_size"} {
		if !slices.Contains(clampedFields, wantField) {
			t.Fatalf("expected %q in clampedFields %v", wantField, clampedFields)
		}
	}

	if _, _, err := ClampAndValidateModelPreset(ModelPreset{Temperature: presetFloat64Ptr(math.NaN())}, omlxCaps); err == nil {
		t.Fatal("expected NaN temperature to fail validation")
	}
	if _, _, err := ClampAndValidateModelPreset(ModelPreset{HotCacheMaxSize: "1GB;rm -rf /"}, omlxCaps); err == nil {
		t.Fatal("expected malformed cache size to fail validation")
	}

	for _, engine := range []string{"llama.cpp", "polystrata", EngineMLX} {
		caps := ResolveModelPresetCapabilities(engine, true, 24<<30, 65536, "qwen3-4b:Q4_K_M")
		if caps.ReadOnly || !caps.SupportsCommonParams || caps.SupportsMemoryGuard || caps.SupportsHotCache || caps.SupportsSSDCache {
			t.Fatalf("managed %s capabilities unexpected: %+v", engine, caps)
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
	}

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
		if !caps.ReadOnly || caps.Managed || !strings.Contains(caps.ReferenceConfig, tc.expect) {
			t.Fatalf("external %s capabilities unexpected: %+v", tc.engine, caps)
		}
		if _, _, err := ClampAndValidateModelPreset(ModelPreset{ContextLength: presetUint64Ptr(8192)}, caps); !errors.Is(err, ErrReadOnlyEngine) {
			t.Fatalf("external %s write err = %v, want ErrReadOnlyEngine", tc.engine, err)
		}
	}
}

func TestExternalReadOnlyEngineRejectedOnPutAndDeleteEvenWithMissingSnapshot(t *testing.T) {
	// Regression for P1 #3: external engines must be rejected on BOTH PUT and
	// DELETE (including apply_now=true), and an attached read-only oMLX backend
	// must NEVER be fooled by client managed=true even when model snapshot is absent.
	stateDir := t.TempDir()
	attachedOMLX, err := NewOMLXBackend(OMLXConfig{
		// Empty BinaryPath => attached read-only external oMLX.
		BaseURL:          "http://127.0.0.1:18001",
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	record := &recorder{}
	lib := New(Options{
		StateDirectory:    stateDir,
		Backends:          []LocalModelBackend{attachedOMLX},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		Publish:           record.publish,
		RuntimeChanged:    record.runtimeChanged,
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)

	var resetCalled atomic.Int32
	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
		OnResetDefaults: func(context.Context, string) (ResetDefaultsResponse, error) {
			resetCalled.Add(1)
			return ResetDefaultsResponse{}, nil
		},
	})

	// Client attempts to spoof managed=true for external oMLX without snapshot row.
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(`{"model_id":"qwen3-8b:4bit","engine":"omlx","managed":true,"preset":{"context_length":8192}}`),
	))
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "read_only_engine") {
		t.Fatalf("expected 400 read_only_engine for attached oMLX PUT, got %d: %s", rec.Code, rec.Body.String())
	}

	// DELETE with apply_now=true on ollama, lmstudio, vllm, and attached oMLX must all return 400 and never call reset.
	for _, eng := range []string{"ollama", "lmstudio", "vllm", "omlx"} {
		rec = httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(
			http.MethodDelete,
			fmt.Sprintf("/v1/local-models/presets?model_id=ext-model:latest&engine=%s&managed=true&apply_now=true", eng),
			nil,
		))
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "read_only_engine") {
			t.Fatalf("DELETE %s expected 400 read_only_engine, got %d: %s", eng, rec.Code, rec.Body.String())
		}
	}
	if resetCalled.Load() != 0 {
		t.Fatalf("OnResetDefaults called %d times for read-only engines, want 0", resetCalled.Load())
	}
}

func TestSyncLocalPiProfileAppliesClampedPresetsRestoresDefaultsAcrossAll4EnginesAndFailsOnCorruptFile(t *testing.T) {
	// Regression for P1 #7 & P2 #8:
	// 1. All 4 managed engines cleanly restore default maxTokens after clearing preset.
	// 2. Manual user edits in models.json are still preserved.
	// 3. Raw out-of-range disk values are clamped on Pi sync.
	// 4. Corrupt presets file returns explicit error instead of silently ignoring.
	for _, tc := range []struct {
		engine  string
		modelID string
		served  string
	}{
		{EngineOMLX, "qwen3-8b:4bit", "qwen3-8b-4bit"},
		{"llama.cpp", "qwen3-4b:Q4_K_M", "qwen3-4b-q4"},
		{"polystrata", "qwen3-8b:poly", "qwen3-8b-poly"},
		{EngineMLX, "qwen3-4b:mlx", "qwen3-4b-mlx"},
	} {
		t.Run(tc.engine, func(t *testing.T) {
			stateDir := t.TempDir()
			store := NewModelPresetStore(stateDir, nil)
			spec := DirectPiModelSpec{
				Provider:      "localmodels-lib-test",
				Model:         tc.served,
				ModelID:       tc.modelID,
				PiModel:       "localmodels-lib-test/" + tc.served,
				Name:          "Test Model",
				API:           "openai-completions",
				BaseURL:       "http://127.0.0.1:18080/v1",
				ContextTokens: 65536,
				Engine:        tc.engine,
				Managed:       presetBoolPtr(true),
			}
			// Capture baseline default maxTokens first.
			piDir, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, spec.PiModel)
			if err != nil {
				t.Fatalf("baseline SyncLocalPiProfile: %v", err)
			}
			readModel := func() piModelEntry {
				raw, rerr := os.ReadFile(filepath.Join(piDir, "models.json"))
				if rerr != nil {
					t.Fatalf("read models.json: %v", rerr)
				}
				var doc piModelsFile
				if uerr := json.Unmarshal(raw, &doc); uerr != nil {
					t.Fatalf("parse models.json: %v", uerr)
				}
				return doc.Providers[spec.Provider].Models[0]
			}
			defaultMax := readModel().MaxTokens

			// Save custom preset max_tokens = 1234.
			caps := ResolveModelPresetCapabilities(tc.engine, true, 24<<30, 65536, tc.modelID)
			if _, _, err := store.Set(tc.modelID, ModelPreset{
				ContextLength: presetUint64Ptr(16384),
				MaxTokens:     presetUint64Ptr(1234),
			}, caps); err != nil {
				t.Fatalf("Set preset: %v", err)
			}
			if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, spec.PiModel); err != nil {
				t.Fatalf("preset SyncLocalPiProfile: %v", err)
			}
			if got := readModel(); got.ContextWindow != 16384 || got.MaxTokens != 1234 {
				t.Fatalf("with preset got ctx=%d maxTokens=%d, want 16384/1234", got.ContextWindow, got.MaxTokens)
			}

			// Delete preset and re-sync -> MUST restore exact default maxTokens, NOT stale 1234!
			if _, err := store.Delete(tc.modelID); err != nil {
				t.Fatalf("Delete preset: %v", err)
			}
			if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, spec.PiModel); err != nil {
				t.Fatalf("post-delete SyncLocalPiProfile: %v", err)
			}
			if got := readModel(); got.ContextWindow != 65536 || got.MaxTokens != defaultMax {
				t.Fatalf("after clearing preset got ctx=%d maxTokens=%d, want 65536/%d", got.ContextWindow, got.MaxTokens, defaultMax)
			}
		})
	}

	// Out-of-range raw disk JSON must still be clamped on Pi sync; corrupt JSON must fail explicitly.
	stateDir := t.TempDir()
	path := ModelPresetsFilePath(stateDir)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{"version":1,"presets":{"qwen3-4b:Q4_K_M":{"context_length":999999,"max_tokens":999999}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	spec := DirectPiModelSpec{
		Provider:      "localmodels-lib-qwen3-4b",
		Model:         "qwen3-4b",
		ModelID:       "qwen3-4b:Q4_K_M",
		PiModel:       "localmodels-lib-qwen3-4b/qwen3-4b",
		API:           "openai-completions",
		BaseURL:       "http://127.0.0.1:18080/v1",
		ContextTokens: 32768,
		Engine:        "llama.cpp",
	}
	piDir, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, spec.PiModel)
	if err != nil {
		t.Fatalf("SyncLocalPiProfile(raw over-range): %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(piDir, "models.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc piModelsFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if got := doc.Providers[spec.Provider].Models[0]; got.ContextWindow != 32768 || got.MaxTokens != 32768 {
		t.Fatalf("expected raw disk preset clamped to 32768/32768, got %d/%d", got.ContextWindow, got.MaxTokens)
	}

	// Corrupt JSON must NOT be silently swallowed.
	if err := os.WriteFile(path, []byte(`{corrupt-json`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, spec.PiModel); err == nil {
		t.Fatal("expected SyncLocalPiProfile to return explicit error on corrupt presets file")
	}
}

func TestOMLXCrossModelResetNativeContextAndRollbackVerification(t *testing.T) {
	// Regression for P1 #4 & P1 #6:
	// 1. Model A preset must NOT leak to Model B (no preset) or to Model A after delete.
	// 2. Lowering Model A context to 4096 must NOT trap native max context at 4096.
	// 3. Failed rollback in ApplyRuntimeRestartTuning must report rollback error.
	stateDir := t.TempDir()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"model-a"},{"id":"model-b"}]}`))
		case r.URL.Path == "/admin/api/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{
					{"id": "model-a", "loaded": false, "context_length": 32768},
					{"id": "model-b", "loaded": false, "context_length": 32768},
				},
			})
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
	if snap == nil || len(snap.Models) < 2 {
		t.Fatalf("expected 2 oMLX models in snapshot, got %+v", snap)
	}
	idA := snap.Models[0].ID
	idB := snap.Models[1].ID

	// Save restrictive preset for Model A: 4096 / 9GB / 2GB / 8GB.
	capsA := ResolveModelPresetCapabilities(EngineOMLX, true, 24<<30, 32768, idA)
	if _, _, err := lib.PresetStore().Set(idA, ModelPreset{
		ContextLength:        presetUint64Ptr(4096),
		MemoryGuardGB:        presetIntPtr(9),
		HotCacheMaxSize:      "2GB",
		PagedSSDCacheMaxSize: "8GB",
	}, capsA); err != nil {
		t.Fatalf("Set A: %v", err)
	}
	if _, err := lib.applyModelPresetBeforeOMLXLoad(context.Background(), idA, backend, true); err != nil {
		t.Fatalf("apply A: %v", err)
	}
	cur := backend.CurrentRestartTuning()
	ctxA, okCtxA := backend.ModelContextPreset(idA)
	if !okCtxA || ctxA != 4096 || cur.MaxContextTokens != 0 || cur.MemoryGuardGB != 9 || cur.HotCacheMaxSize != "2GB" || cur.PagedSSDCacheMaxSize != "8GB" {
		t.Fatalf("expected per-model A context=4096 and memory/KV tuning active without mutating global MaxContextTokens, got ctxA=%d(%v) tuning=%+v", ctxA, okCtxA, cur)
	}

	// Refresh snapshot so row.ContextTokens reflects 4096; verify user can STILL raise back to 16384!
	lib.Refresh(context.Background())
	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{StateDir: stateDir, Library: lib})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		bytes.NewBufferString(fmt.Sprintf(`{"model_id":%q,"engine":"omlx","preset":{"context_length":16384}}`, idA)),
	))
	if rec.Code != http.StatusOK {
		t.Fatalf("raise A context to 16384 failed: %d %s", rec.Code, rec.Body.String())
	}
	var raiseEnv struct {
		OK   bool                    `json:"ok"`
		Data ModelPresetSaveResponse `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &raiseEnv); err != nil || !raiseEnv.OK {
		t.Fatalf("decode raise response: %v", err)
	}
	if raiseEnv.Data.Capabilities.Bounds.ContextLengthMax != 32768 {
		t.Fatalf("ContextLengthMax = %d, want unclamped native 32768", raiseEnv.Data.Capabilities.Bounds.ContextLengthMax)
	}
	if raiseEnv.Data.Effective.ContextLength == nil || *raiseEnv.Data.Effective.ContextLength != 16384 {
		t.Fatalf("raised context trapped: %+v", raiseEnv.Data.Effective)
	}

	// Now load Model B (no preset) -> backend MUST restore clean default baseline!
	if _, err := lib.applyModelPresetBeforeOMLXLoad(context.Background(), idB, backend, true); err != nil {
		t.Fatalf("apply B (no preset): %v", err)
	}
	afterB := backend.CurrentRestartTuning()
	if afterB.MaxContextTokens != 0 || afterB.MemoryGuardGB != 15 || afterB.HotCacheMaxSize != "1GB" || afterB.PagedSSDCacheMaxSize != "32GB" {
		t.Fatalf("Model A preset leaked into Model B: got %+v", afterB)
	}

	// Rollback failure reporting in ApplyRuntimeRestartTuning.
	nextGuard := 10
	err = backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
		MemoryGuardGB: &nextGuard,
	}, OMLXRestartTuningOptions{
		ActiveRequests: func(context.Context) (int, error) { return 0, nil },
		StopFn:         func(context.Context) error { return nil },
		StartFn:        func(context.Context, OMLXConfig, map[string]string) error { return errors.New("start failed") },
		HealthFn:       func(context.Context) bool { return false },
	})
	if err == nil || !strings.Contains(err.Error(), "rollback to previous config also failed") {
		t.Fatalf("expected explicit rollback failure error, got %v", err)
	}
}

func TestLoadedModelApplyNowFalseIsolatesRunningSessionAndFailClosedRollback(t *testing.T) {
	// Regression for P1 #2, #5, #6, #7:
	// 1. apply_now=false on loaded model keeps current session frozen until reload.
	// 2. apply_now=true reload failure rolls back disk preset AND live MaxContextTokens.
	// 3. DELETE apply_now=true failure restores original preset AND never calls global OnResetDefaults.
	// 4. Out-of-range raw disk preset is clamped before backend apply.
	stateDir := t.TempDir()
	var failLoad atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"qwen3-8b-4bit"}]}`))
		case r.URL.Path == "/admin/api/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{{
					"id":             "qwen3-8b-4bit",
					"loaded":         true,
					"context_length": 32768,
				}},
			})
		case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
			if failLoad.Load() {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"error":"simulated load failure"}`))
				return
			}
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

	modelID := lib.Snapshot().Models[0].ID
	var globalResetCalls atomic.Int32
	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
		OnResetDefaults: func(context.Context, string) (ResetDefaultsResponse, error) {
			globalResetCalls.Add(1)
			return ResetDefaultsResponse{}, nil
		},
	})

	// 1. Model is already loaded with defaults; save preset with apply_now=false.
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(fmt.Sprintf(`{"model_id":%q,"engine":"omlx","apply_now":false,"preset":{"context_length":8192,"temperature":0.2,"max_tokens":1024}}`, modelID)),
	))
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT next_load = %d %s", rec.Code, rec.Body.String())
	}
	// Active running session MUST NOT see the next_load preset yet!
	if active, ok := lib.PresetForRuntimeModel(modelID); ok {
		t.Fatalf("apply_now=false leaked into running model session: %+v", active)
	}

	// 2. Now apply_now=true succeeds -> active session updates to 8192 / 0.2 / 1024.
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(fmt.Sprintf(`{"model_id":%q,"engine":"omlx","apply_now":true,"preset":{"context_length":8192,"temperature":0.2,"max_tokens":1024}}`, modelID)),
	))
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT apply_now=true = %d %s", rec.Code, rec.Body.String())
	}
	if active, ok := lib.PresetForRuntimeModel(modelID); !ok || *active.Temperature != 0.2 || *active.MaxTokens != 1024 {
		t.Fatalf("expected active session updated after apply_now=true, got ok=%v active=%+v", ok, active)
	}
	if got, ok := backend.ModelContextPreset(modelID); !ok || got != 8192 {
		t.Fatalf("live per-model ModelContextPreset = %d (%v), want 8192", got, ok)
	}
	if globalCtx := backend.MaxContextTokens(); globalCtx != 0 {
		t.Fatalf("global MaxContextTokens mutated to %d, want 0", globalCtx)
	}

	// 3. Failing apply_now=true PUT must roll back disk preset AND live per-model context!
	failLoad.Store(true)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(fmt.Sprintf(`{"model_id":%q,"engine":"omlx","apply_now":true,"preset":{"context_length":4096,"temperature":0.9}}`, modelID)),
	))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 on failed reload apply_now=true, got %d %s", rec.Code, rec.Body.String())
	}
	if got, ok := backend.ModelContextPreset(modelID); !ok || got != 8192 {
		t.Fatalf("live per-model ModelContextPreset not rolled back: got %d (%v), want 8192", got, ok)
	}
	diskAfterPutFail, ok, err := lib.PresetStore().Get(modelID)
	if err != nil || !ok || *diskAfterPutFail.ContextLength != 8192 || *diskAfterPutFail.Temperature != 0.2 {
		t.Fatalf("disk preset not rolled back after failed apply_now PUT: ok=%v got=%+v err=%v", ok, diskAfterPutFail, err)
	}

	// 4. Failing DELETE apply_now=true must restore original preset AND NEVER call global OnResetDefaults!
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(
		http.MethodDelete,
		fmt.Sprintf("/v1/local-models/presets?model_id=%s&engine=omlx&apply_now=true", modelID),
		nil,
	))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 on failed reload DELETE apply_now=true, got %d %s", rec.Code, rec.Body.String())
	}
	diskAfterDelFail, ok, err := lib.PresetStore().Get(modelID)
	if err != nil || !ok || *diskAfterDelFail.ContextLength != 8192 || *diskAfterDelFail.Temperature != 0.2 {
		t.Fatalf("original preset lost after failed DELETE reload: ok=%v got=%+v err=%v", ok, diskAfterDelFail, err)
	}
	if globalResetCalls.Load() != 0 {
		t.Fatalf("single-model DELETE called global OnResetDefaults %d times, want 0", globalResetCalls.Load())
	}

	// 5. Out-of-range raw disk preset must be clamped when applied before load.
	rawPath := ModelPresetsFilePath(stateDir)
	if err := os.WriteFile(rawPath, []byte(fmt.Sprintf(`{"version":1,"presets":{%q:{"context_length":999999,"memory_guard_gb":999,"hot_cache_max_size":"99GB","paged_ssd_cache_max_size":"999GB"}}}`, modelID)), 0o600); err != nil {
		t.Fatal(err)
	}
	applied, err := lib.applyModelPresetBeforeOMLXLoad(context.Background(), modelID, backend, true)
	if err != nil {
		t.Fatalf("applyModelPresetBeforeOMLXLoad(over-range): %v", err)
	}
	tuning := backend.CurrentRestartTuning()
	modelCtx, okModelCtx := backend.ModelContextPreset(modelID)
	if tuning.MemoryGuardGB != 20 || tuning.HotCacheMaxSize != "10GB" || tuning.PagedSSDCacheMaxSize != "256GB" || !okModelCtx || modelCtx != 32768 || applied == nil {
		t.Fatalf("raw disk preset bypassed clamping on load: tuning=%+v modelCtx=%d(%v) applied=%+v", tuning, modelCtx, okModelCtx, applied)
	}
}

func TestLibraryLoadFailsClosedWhenPresetApplyFails(t *testing.T) {
	// Regression for P1 #6: if applying memory/KV limits fails before load
	// (e.g., running backend cannot restart under autoRestart=true or corrupt
	// presets file), Act(ActionLoad) MUST fail closed and NEVER call LoadModel.
	stateDir := t.TempDir()
	var loadPOSTCount atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"qwen3-8b-4bit"}]}`))
		case r.URL.Path == "/admin/api/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{{"id": "qwen3-8b-4bit", "loaded": false, "context_length": 32768}},
			})
		case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
			loadPOSTCount.Add(1)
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
	// Simulate running managed backend whose restart fails because BinaryPath does not exist.
	backend.mu.Lock()
	backend.running = true
	backend.mu.Unlock()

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

	modelID := lib.Snapshot().Models[0].ID
	caps := ResolveModelPresetCapabilities(EngineOMLX, true, 24<<30, 32768, modelID)
	if _, _, err := lib.PresetStore().Set(modelID, ModelPreset{
		MemoryGuardGB: presetIntPtr(9),
	}, caps); err != nil {
		t.Fatal(err)
	}

	refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: modelID}, time.Now().Add(10*time.Second))
	if !answered || refusal == nil {
		t.Fatalf("expected load refusal when memory guard restart fails, got answered=%v refusal=%+v", answered, refusal)
	}
	if loadPOSTCount.Load() != 0 {
		t.Fatalf("fail-open bug: LoadModel POST called %d times after memory limit apply failed", loadPOSTCount.Load())
	}
}

func TestModelPresetStoreSymlinkAliasSharesLockAcross20ConcurrentHTTPPuts(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink directory alias test requires POSIX symlinks")
	}
	// Regression for P1-1: real stateDir and symlinked stateDir pointing to the
	// same physical directory must share one singleton lock and version map so
	// 20 concurrent PUTs across both paths preserve all 20/20 models.
	realDir := t.TempDir()
	linkParent := t.TempDir()
	linkDir := filepath.Join(linkParent, "state-alias")
	if err := os.Symlink(realDir, linkDir); err != nil {
		t.Fatalf("symlink stateDir: %v", err)
	}

	storeReal := NewModelPresetStore(realDir, nil)
	storeLink := NewModelPresetStore(linkDir, nil)
	if storeReal != storeLink {
		t.Fatalf("expected symlink alias to resolve to same *ModelPresetStore singleton (%p != %p)", storeReal, storeLink)
	}

	handlerReal := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir:              realDir,
		StandaloneManagedOMLX: true,
	})
	handlerLink := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir:              linkDir,
		StandaloneManagedOMLX: true,
	})

	const total = 20
	var wg sync.WaitGroup
	errs := make(chan error, total)
	for i := 0; i < total; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			id := fmt.Sprintf("symlink-model-%02d:4bit", idx)
			body := fmt.Sprintf(`{"model_id":%q,"engine":"omlx","preset":{"context_length":%d,"temperature":0.4}}`, id, 8192+idx*512)
			rec := httptest.NewRecorder()
			h := handlerReal
			if idx%2 == 1 {
				h = handlerLink
			}
			h.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(body)))
			if rec.Code != http.StatusOK {
				errs <- fmt.Errorf("PUT %s status=%d body=%s", id, rec.Code, rec.Body.String())
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}

	doc, err := storeReal.List()
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(doc.Presets) != total {
		t.Fatalf("persisted preset count across symlink alias = %d, want %d", len(doc.Presets), total)
	}
}

func TestExternalEngineSpoofingRejectedAndPiSyncRespectsManagedOwnership(t *testing.T) {
	// Regression for P1-2:
	// 1. With only an external attached oMLX registered and no snapshot yet,
	//    forging engine="llama.cpp" on PUT/DELETE must fail with 400 read_only_engine.
	// 2. Even if a preset file exists on disk for that external model, refreshing
	//    the attached oMLX backend and syncing Pi must NEVER apply the preset
	//    (8192 / 1234) to the read-only external model in models.json.
	stateDir := t.TempDir()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"ext-omlx-model"}]}`))
		case r.URL.Path == "/admin/api/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{{
					"id":             "ext-omlx-model",
					"loaded":         true,
					"context_length": 32768,
				}},
			})
		default:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer srv.Close()

	attachedOMLX, err := NewOMLXBackend(OMLXConfig{
		// Empty BinaryPath => external attached read-only oMLX.
		BaseURL:          srv.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	record := &recorder{}
	lib := New(Options{
		StateDirectory:    stateDir,
		Backends:          []LocalModelBackend{attachedOMLX},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		Publish:           record.publish,
		RuntimeChanged:    record.runtimeChanged,
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)

	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
	})

	// Before any snapshot exists, spoofing engine=llama.cpp must be rejected on PUT & DELETE.
	for _, tc := range []struct {
		method string
		url    string
		body   string
	}{
		{http.MethodPut, "/v1/local-models/presets", `{"model_id":"ext-omlx-model","engine":"llama.cpp","preset":{"context_length":8192,"max_tokens":1234}}`},
		{http.MethodDelete, "/v1/local-models/presets?model_id=ext-omlx-model&engine=llama.cpp&apply_now=true", ""},
	} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.url, strings.NewReader(tc.body)))
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "read_only_engine") {
			t.Fatalf("%s forged llama.cpp expected 400 read_only_engine, got %d: %s", tc.method, rec.Code, rec.Body.String())
		}
	}

	// Manually plant a raw preset on disk for ext-omlx-model, then Refresh + Pi sync.
	rawPath := ModelPresetsFilePath(stateDir)
	if err := os.MkdirAll(filepath.Dir(rawPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(rawPath, []byte(`{"version":1,"presets":{"ext-omlx-model":{"context_length":8192,"max_tokens":1234}}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	lib.Refresh(context.Background())

	modelsPath := filepath.Join(ManagedPiDir(stateDir), "models.json")
	raw, err := os.ReadFile(modelsPath)
	if err != nil {
		t.Fatalf("read models.json: %v", err)
	}
	var doc piModelsFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("parse models.json: %v", err)
	}
	var found bool
	for _, prov := range doc.Providers {
		for _, m := range prov.Models {
			if m.ID == "ext-omlx-model" {
				found = true
				if m.ContextWindow != 32768 || m.MaxTokens == 1234 {
					t.Fatalf("external read-only oMLX model in models.json polluted by preset: ctx=%d maxTokens=%d (want 32768 / non-1234 default)", m.ContextWindow, m.MaxTokens)
				}
			}
		}
	}
	if !found {
		t.Fatalf("expected ext-omlx-model in models.json: %s", string(raw))
	}
}

func TestCoLoadedOMLXModelsIsolatePerModelContextPresets(t *testing.T) {
	// Regression for P1-3: when Model A and Model B are both loaded (32768 each,
	// Model B has no preset), setting Model A context_length=8192 with apply_now=true
	// must NOT pollute Model B in either Library.Snapshot() or Pi models.json.
	stateDir := t.TempDir()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"model-a"},{"id":"model-b"}]}`))
		case r.URL.Path == "/admin/api/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{
					{"id": "model-a", "loaded": true, "context_length": 32768},
					{"id": "model-b", "loaded": true, "context_length": 32768},
				},
			})
		case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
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

	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
	})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(`{"model_id":"model-a","engine":"omlx","apply_now":true,"preset":{"context_length":8192}}`),
	))
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT model-a apply_now=true failed: %d %s", rec.Code, rec.Body.String())
	}

	snap := lib.Snapshot()
	ctxByID := make(map[string]uint64)
	for _, m := range snap.Models {
		ctxByID[m.ID] = m.ContextTokens
	}
	if ctxByID["model-a"] != 8192 || ctxByID["model-b"] != 32768 {
		t.Fatalf("co-loaded snapshot context isolation broken: model-a=%d model-b=%d (want 8192 / 32768)", ctxByID["model-a"], ctxByID["model-b"])
	}
	if backend.MaxContextTokens() != 0 {
		t.Fatalf("global backend.MaxContextTokens mutated to %d, want 0", backend.MaxContextTokens())
	}

	raw, err := os.ReadFile(filepath.Join(ManagedPiDir(stateDir), "models.json"))
	if err != nil {
		t.Fatalf("read models.json: %v", err)
	}
	var doc piModelsFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("parse models.json: %v", err)
	}
	piCtx := make(map[string]uint64)
	for _, prov := range doc.Providers {
		for _, m := range prov.Models {
			piCtx[m.ID] = m.ContextWindow
		}
	}
	if piCtx["model-a"] != 8192 || piCtx["model-b"] != 32768 {
		t.Fatalf("co-loaded models.json context isolation broken: model-a=%d model-b=%d (want 8192 / 32768)", piCtx["model-a"], piCtx["model-b"])
	}
}

func TestModelSourceApplyPreservesFrozenLoadedPresetOnApplyNowFalse(t *testing.T) {
	// Regression for P1-4: after saving a preset with apply_now=false on a
	// loaded model, calling ModelSource.Apply to re-select that loaded model
	// must share Library's frozen loaded snapshot and NEVER write the pending
	// next_load preset to models.json.
	stateDir := t.TempDir()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"qwen3-8b-4bit"}]}`))
		case r.URL.Path == "/admin/api/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{{
					"id":             "qwen3-8b-4bit",
					"loaded":         true,
					"context_length": 32768,
				}},
			})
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

	modelID := lib.Snapshot().Models[0].ID
	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
	})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(fmt.Sprintf(`{"model_id":%q,"engine":"omlx","apply_now":false,"preset":{"context_length":8192,"max_tokens":1234}}`, modelID)),
	))
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT apply_now=false failed: %d %s", rec.Code, rec.Body.String())
	}

	source := NewModelSource(ModelSourceOptions{
		StateDirectory: stateDir,
		Library:        lib,
	})
	if _, err := source.Apply(context.Background(), ModelSourceApply{
		Mode:         "local",
		LocalModelID: modelID,
	}); err != nil {
		t.Fatalf("ModelSource.Apply: %v", err)
	}

	raw, err := os.ReadFile(filepath.Join(ManagedPiDir(stateDir), "models.json"))
	if err != nil {
		t.Fatalf("read models.json: %v", err)
	}
	var doc piModelsFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("parse models.json: %v", err)
	}
	for _, prov := range doc.Providers {
		for _, m := range prov.Models {
			if m.ID == "qwen3-8b-4bit" {
				if m.ContextWindow != 32768 || m.MaxTokens == 1234 {
					t.Fatalf("ModelSource.Apply leaked pending apply_now=false preset into models.json: ctx=%d maxTokens=%d", m.ContextWindow, m.MaxTokens)
				}
			}
		}
	}
}

func TestHTTPCancelReloadPreventsLateBackgroundLoadFromOverwritingRollback(t *testing.T) {
	// Regression for P1-5: when an HTTP PUT apply_now=true (2222) cancels mid-load
	// and rolls back to 1111, a late background POST /load that completes afterwards
	// MUST NOT overwrite the rolled-back frozen value (1111 -> 2222).
	stateDir := t.TempDir()
	var blockLoad atomic.Bool
	loadEntered := make(chan struct{}, 1)
	releaseLoad := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"qwen3-8b-4bit"}]}`))
		case r.URL.Path == "/admin/api/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{{
					"id":             "qwen3-8b-4bit",
					"loaded":         true,
					"context_length": 32768,
				}},
			})
		case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
			if blockLoad.Load() {
				select {
				case loadEntered <- struct{}{}:
				default:
				}
				<-releaseLoad
			}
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

	modelID := lib.Snapshot().Models[0].ID
	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
	})

	// Seed active loaded preset = 1111.
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(fmt.Sprintf(`{"model_id":%q,"engine":"omlx","apply_now":true,"preset":{"max_tokens":1111}}`, modelID)),
	))
	if rec.Code != http.StatusOK {
		t.Fatalf("seed 1111 failed: %d %s", rec.Code, rec.Body.String())
	}

	// Start PUT apply_now=true with 2222 whose HTTP context cancels mid-load.
	blockLoad.Store(true)
	reqCtx, cancelReq := context.WithCancel(context.Background())
	req := httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(fmt.Sprintf(`{"model_id":%q,"engine":"omlx","apply_now":true,"preset":{"max_tokens":2222}}`, modelID)),
	).WithContext(reqCtx)
	rec2 := httptest.NewRecorder()
	doneCh := make(chan struct{})
	go func() {
		defer close(doneCh)
		handler.ServeHTTP(rec2, req)
	}()

	select {
	case <-loadEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for slow /load to start")
	}
	cancelReq()
	select {
	case <-doneCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for cancelled PUT to return")
	}
	if rec2.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 on cancelled reload, got %d %s", rec2.Code, rec2.Body.String())
	}

	// Let the late background /load finish with HTTP 200 AFTER rollback already ran.
	close(releaseLoad)
	time.Sleep(150 * time.Millisecond)

	active, ok := lib.PresetForRuntimeModel(modelID)
	if !ok || active.MaxTokens == nil || *active.MaxTokens != 1111 {
		t.Fatalf("late background load clobbered rolled-back frozen preset: got ok=%v preset=%+v, want max_tokens=1111", ok, active)
	}
	disk, ok, err := lib.PresetStore().Get(modelID)
	if err != nil || !ok || disk.MaxTokens == nil || *disk.MaxTokens != 1111 {
		t.Fatalf("disk preset drifted after late background load: ok=%v disk=%+v err=%v", ok, disk, err)
	}
}

func TestZeroByteCorruptedPresetsFileFailsClosedOnReadPiSyncAndLoad(t *testing.T) {
	// Regression for P1-6: an existing 0-byte (truncated) presets file must be
	// treated as corruption (explicit error), never as os.ErrNotExist.
	stateDir := t.TempDir()
	var loadPOSTCount atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"qwen3-8b-4bit"}]}`))
		case r.URL.Path == "/admin/api/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{{"id": "qwen3-8b-4bit", "loaded": false, "context_length": 32768}},
			})
		case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
			loadPOSTCount.Add(1)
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

	modelID := lib.Snapshot().Models[0].ID
	presetPath := ModelPresetsFilePath(stateDir)
	if err := os.MkdirAll(filepath.Dir(presetPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(presetPath, []byte{}, 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. Store List/Get must fail explicitly.
	if _, err := lib.PresetStore().List(); err == nil {
		t.Fatal("expected 0-byte presets file to fail List")
	}
	if _, _, err := lib.PresetStore().Get(modelID); err == nil {
		t.Fatal("expected 0-byte presets file to fail Get")
	}

	// 2. HTTP GET must return 500.
	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{StateDir: stateDir, Library: lib})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/local-models/presets?model_id="+modelID, nil))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 on 0-byte presets file GET, got %d %s", rec.Code, rec.Body.String())
	}

	// 3. Pi sync must fail explicitly.
	spec := DirectPiModelSpec{
		Provider:      "localmodels-lib-test",
		Model:         "qwen3-8b-4bit",
		ModelID:       modelID,
		PiModel:       "localmodels-lib-test/qwen3-8b-4bit",
		API:           "openai-completions",
		BaseURL:       "http://127.0.0.1:18080/v1",
		ContextTokens: 32768,
		Engine:        EngineOMLX,
		Managed:       presetBoolPtr(true),
	}
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, spec.PiModel); err == nil {
		t.Fatal("expected SyncLocalPiProfile to fail on 0-byte presets file")
	}

	// 4. Load MUST fail closed and never POST /load.
	refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: modelID}, time.Now().Add(5*time.Second))
	if !answered || refusal == nil {
		t.Fatalf("expected load refusal on 0-byte presets file, got answered=%v refusal=%+v", answered, refusal)
	}
	if loadPOSTCount.Load() != 0 {
		t.Fatalf("0-byte presets file allowed %d /load POSTs, want 0", loadPOSTCount.Load())
	}

	// 5. Removing the file (os.ErrNotExist) restores normal empty-preset reads.
	if err := os.Remove(presetPath); err != nil {
		t.Fatal(err)
	}
	doc, err := lib.PresetStore().List()
	if err != nil || len(doc.Presets) != 0 {
		t.Fatalf("expected absent presets file to return empty map, got doc=%+v err=%v", doc, err)
	}
}

func TestNoPresetLoadPreservesDynamicGlobalOMLXTuningPolicy(t *testing.T) {
	// Regression for P1-8: when a user dynamically updates global oMLX tuning
	// (e.g. 9 GB memory guard and 16384 max_context_tokens via the tuning API),
	// loading a model with no preset must preserve the user's dynamic global
	// policy instead of resetting back to startup defaults (15 GB / 0).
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
	fakeRestartOpts := OMLXRestartTuningOptions{
		ActiveRequests: func(context.Context) (int, error) { return 0, nil },
		StopFn:         func(context.Context) error { return nil },
		StartFn:        func(context.Context, OMLXConfig, map[string]string) error { return nil },
		HealthFn:       func(context.Context) bool { return true },
	}

	// User dynamically sets global tuning to 9 GB and 16384 context ceiling.
	guard9 := 9
	if err := backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
		MemoryGuardGB: &guard9,
	}, fakeRestartOpts); err != nil {
		t.Fatalf("global ApplyRuntimeRestartTuning(9GB): %v", err)
	}
	backend.SetMaxContextTokens(16384)

	// Load a model with NO preset -> must keep 9 GB and 16384!
	if err := backend.ApplyEffectivePresetBeforeLoad(context.Background(), nil, "model-no-preset", nil, true, fakeRestartOpts); err != nil {
		t.Fatalf("ApplyEffectivePresetBeforeLoad(nil): %v", err)
	}
	cur := backend.CurrentRestartTuning()
	if cur.MemoryGuardGB != 9 || cur.MaxContextTokens != 16384 {
		t.Fatalf("no-preset load clobbered dynamic global tuning: got %+v, want MemoryGuardGB=9 MaxContextTokens=16384", cur)
	}

	// Apply a per-model preset (6 GB / 8192) for model-custom, then load
	// model-no-preset -> must revert back to dynamic global 9 GB / 16384, NOT 15 GB / 0!
	if err := backend.ApplyEffectivePresetBeforeLoad(context.Background(), nil, "model-custom", &ModelPreset{
		MemoryGuardGB: presetIntPtr(6),
		ContextLength: presetUint64Ptr(8192),
	}, true, fakeRestartOpts); err != nil {
		t.Fatalf("ApplyEffectivePresetBeforeLoad(custom): %v", err)
	}
	if cur := backend.CurrentRestartTuning(); cur.MemoryGuardGB != 6 || cur.MaxContextTokens != 16384 {
		t.Fatalf("custom preset expected 6GB + untouched global 16384, got %+v", cur)
	}
	if err := backend.ApplyEffectivePresetBeforeLoad(context.Background(), nil, "model-no-preset", nil, true, fakeRestartOpts); err != nil {
		t.Fatalf("ApplyEffectivePresetBeforeLoad(no-preset after custom): %v", err)
	}
	after := backend.CurrentRestartTuning()
	if after.MemoryGuardGB != 9 || after.MaxContextTokens != 16384 {
		t.Fatalf("expected revert to dynamic global baseline 9GB/16384, got %+v", after)
	}
}

func TestOMLXDefaultsReflect24GiBSafeClampWhileBoundsKeepNativeMax(t *testing.T) {
	// Regression for P1-9: on a 24 GiB host with an 8B model whose native
	// context is 131072, GET defaults must return the real automatic safe default
	// (32768) while Bounds.ContextLengthMax stays 131072, and saving ONLY
	// temperature must keep the model protected at 32768.
	stateDir := t.TempDir()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"qwen3-8b-4bit"}]}`))
		case r.URL.Path == "/admin/api/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{{
					"id":             "qwen3-8b-4bit",
					"loaded":         true,
					"context_length": 131072,
					"parameters":     "8B",
					"memory_bytes":   5 << 30,
				}},
			})
		case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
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

	modelID := lib.Snapshot().Models[0].ID
	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
	})

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/local-models/presets?model_id="+modelID, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET presets failed: %d %s", rec.Code, rec.Body.String())
	}
	var env struct {
		OK   bool            `json:"ok"`
		Data ModelPresetView `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil || !env.OK {
		t.Fatalf("decode GET response: %v", err)
	}
	if env.Data.Capabilities.Bounds.ContextLengthMax != 131072 {
		t.Fatalf("Bounds.ContextLengthMax = %d, want native 131072", env.Data.Capabilities.Bounds.ContextLengthMax)
	}
	if env.Data.Defaults.ContextLength == nil || *env.Data.Defaults.ContextLength != 32768 {
		t.Fatalf("Defaults.ContextLength = %v, want 24 GiB safe auto default 32768", env.Data.Defaults.ContextLength)
	}

	// Submitting ONLY temperature preserves automatic 32768 protection.
	recPut := httptest.NewRecorder()
	handler.ServeHTTP(recPut, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(fmt.Sprintf(`{"model_id":%q,"engine":"omlx","apply_now":true,"preset":{"temperature":0.4}}`, modelID)),
	))
	if recPut.Code != http.StatusOK {
		t.Fatalf("PUT temperature-only failed: %d %s", recPut.Code, recPut.Body.String())
	}
	if got := lib.Snapshot().Models[0].ContextTokens; got != 32768 {
		t.Fatalf("temperature-only save broke 24 GiB context protection: got %d, want 32768", got)
	}
}

func TestOverlappingDeletesAdvanceVersionPreventingResurrectionOnReloadFailure(t *testing.T) {
	// Regression for P2-1: when DELETE #1 is blocked in reload (later failing 500)
	// and overlapping DELETE #2 succeeds with 200, DELETE #1's rollback MUST NOT
	// resurrect the deleted preset on disk.
	stateDir := t.TempDir()
	loadEntered := make(chan struct{}, 1)
	releaseLoad := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"qwen3-8b-4bit"}]}`))
		case r.URL.Path == "/admin/api/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{{"id": "qwen3-8b-4bit", "loaded": true, "context_length": 32768}},
			})
		case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
			select {
			case loadEntered <- struct{}{}:
			default:
			}
			<-releaseLoad
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"error":"reload failed"}`))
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

	modelID := lib.Snapshot().Models[0].ID
	caps := ResolveModelPresetCapabilities(EngineOMLX, true, 24<<30, 32768, modelID)
	if _, _, err := lib.PresetStore().Set(modelID, ModelPreset{Temperature: presetFloat64Ptr(0.3)}, caps); err != nil {
		t.Fatal(err)
	}

	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{StateDir: stateDir, Library: lib})
	rec1 := httptest.NewRecorder()
	done1 := make(chan struct{})
	go func() {
		defer close(done1)
		handler.ServeHTTP(rec1, httptest.NewRequest(
			http.MethodDelete,
			fmt.Sprintf("/v1/local-models/presets?model_id=%s&engine=omlx&apply_now=true", modelID),
			nil,
		))
	}()

	select {
	case <-loadEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for DELETE #1 reload to enter")
	}

	// Overlapping DELETE #2 (apply_now=false) returns 200 while DELETE #1 is stuck.
	rec2 := httptest.NewRecorder()
	handler.ServeHTTP(rec2, httptest.NewRequest(
		http.MethodDelete,
		fmt.Sprintf("/v1/local-models/presets?model_id=%s&engine=omlx&apply_now=false", modelID),
		nil,
	))
	if rec2.Code != http.StatusOK {
		t.Fatalf("overlapping DELETE #2 expected 200, got %d %s", rec2.Code, rec2.Body.String())
	}

	// Now let DELETE #1 fail with 500; its rollback must NOT resurrect modelID!
	close(releaseLoad)
	<-done1
	if rec1.Code != http.StatusInternalServerError {
		t.Fatalf("DELETE #1 expected 500 on failed reload, got %d %s", rec1.Code, rec1.Body.String())
	}
	if _, exists, err := lib.PresetStore().Get(modelID); err != nil || exists {
		t.Fatalf("overlapping DELETE rollback resurrected deleted preset: exists=%v err=%v", exists, err)
	}
}

func TestCrashToFailedAndStopAllClearFrozenLoadedPresets(t *testing.T) {
	// Regression for P2-2: transitioning a loaded model to "failed" (unexpected
	// managed crash) and calling resetStateAfterStop (StopAll) must both clear
	// activeLoadedPresets and per-model oMLX context overrides.
	stateDir := t.TempDir()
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

	modelID := "qwen3-8b:4bit"
	lib.FreezeLoadedPreset(modelID, &ModelPreset{
		ContextLength: presetUint64Ptr(8192),
		Temperature:   presetFloat64Ptr(0.25),
	})
	backend.SetModelContextPreset(modelID, 8192)

	// 1. Unexpected crash snapshot ("failed") clears frozen session and per-model context.
	lib.commit(wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{{
			ID:     modelID,
			State:  "failed",
			Engine: EngineOMLX,
		}},
	}, true, nil)

	if snap := lib.SnapshotLoadedPresets(); len(snap) != 0 {
		t.Fatalf("expected activeLoadedPresets cleared after failed crash row, got %+v", snap)
	}
	if ctxVal, ok := backend.ModelContextPreset(modelID); ok || ctxVal != 0 {
		t.Fatalf("expected oMLX per-model context cleared after crash, got %d (%v)", ctxVal, ok)
	}

	// 2. StopAll (resetStateAfterStop) clears all frozen sessions and per-model contexts.
	lib.FreezeLoadedPreset(modelID, &ModelPreset{Temperature: presetFloat64Ptr(0.4)})
	backend.SetModelContextPreset(modelID, 16384)
	lib.resetStateAfterStop(stateDir)
	if snap := lib.SnapshotLoadedPresets(); len(snap) != 0 {
		t.Fatalf("expected activeLoadedPresets cleared after resetStateAfterStop, got %+v", snap)
	}
	if ctxVal, ok := backend.ModelContextPreset(modelID); ok || ctxVal != 0 {
		t.Fatalf("expected oMLX per-model context cleared after resetStateAfterStop, got %d (%v)", ctxVal, ok)
	}
}

func TestListModelPresetsEndpointClampsOutOfRangeDiskValues(t *testing.T) {
	// Regression for P2-3: GET /v1/local-models/presets (list without model_id)
	// must clamp out-of-range disk values identically to single-model GET.
	stateDir := t.TempDir()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"qwen3-8b-4bit"}]}`))
		case r.URL.Path == "/admin/api/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{{"id": "qwen3-8b-4bit", "loaded": false, "context_length": 32768}},
			})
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

	modelID := lib.Snapshot().Models[0].ID
	rawPath := ModelPresetsFilePath(stateDir)
	if err := os.MkdirAll(filepath.Dir(rawPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(rawPath, []byte(fmt.Sprintf(`{"version":1,"presets":{%q:{"context_length":999999,"temperature":9.9,"max_tokens":999999,"memory_guard_gb":999,"hot_cache_max_size":"99GB","paged_ssd_cache_max_size":"999GB"}}}`, modelID)), 0o600); err != nil {
		t.Fatal(err)
	}

	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{StateDir: stateDir, Library: lib})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/local-models/presets", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET list presets failed: %d %s", rec.Code, rec.Body.String())
	}
	var env struct {
		OK   bool                 `json:"ok"`
		Data ModelPresetsListView `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil || !env.OK {
		t.Fatalf("decode list response: %v", err)
	}
	got, ok := env.Data.Presets[modelID]
	if !ok {
		t.Fatalf("expected %s in clamped list response: %+v", modelID, env.Data.Presets)
	}
	if *got.ContextLength != 32768 || *got.Temperature != 2.0 || *got.MaxTokens != 32768 ||
		*got.MemoryGuardGB != 20 || got.HotCacheMaxSize != "10GB" || got.PagedSSDCacheMaxSize != "256GB" {
		t.Fatalf("list endpoint returned unclamped preset: %+v", got)
	}
}

func TestSyncLocalPiProfilePropagatesTrackerErrorsAndRestoresPriorManualMaxTokens(t *testing.T) {
	// Regression for P2-4 & P2-5:
	// 1. Pre-existing manual maxTokens (2345) is recorded when a preset (1234)
	//    is enabled and reliably restored when the preset is later cleared.
	// 2. Manual edits made AFTER a preset is active (3456) are preserved when
	//    the preset is cleared.
	// 3. Corrupted or unwritable preset-applied-max-tokens tracking file returns
	//    explicit errors instead of being silently swallowed.
	stateDir := t.TempDir()
	store := NewModelPresetStore(stateDir, nil)
	spec := DirectPiModelSpec{
		Provider:      "localmodels-lib-manual",
		Model:         "qwen3-4b",
		ModelID:       "qwen3-4b:Q4_K_M",
		PiModel:       "localmodels-lib-manual/qwen3-4b",
		Name:          "Qwen3 4B",
		API:           "openai-completions",
		BaseURL:       "http://127.0.0.1:18080/v1",
		ContextTokens: 65536,
		Engine:        "llama.cpp",
		Managed:       presetBoolPtr(true),
	}

	piDir, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, spec.PiModel)
	if err != nil {
		t.Fatalf("initial SyncLocalPiProfile: %v", err)
	}
	modelsPath := filepath.Join(piDir, "models.json")
	setManualMaxTokens := func(val uint64) {
		t.Helper()
		raw, rerr := os.ReadFile(modelsPath)
		if rerr != nil {
			t.Fatal(rerr)
		}
		var doc piModelsFile
		if uerr := json.Unmarshal(raw, &doc); uerr != nil {
			t.Fatal(uerr)
		}
		p := doc.Providers[spec.Provider]
		p.Models[0].MaxTokens = val
		doc.Providers[spec.Provider] = p
		encoded, merr := json.MarshalIndent(doc, "", "  ")
		if merr != nil {
			t.Fatal(merr)
		}
		if werr := os.WriteFile(modelsPath, encoded, 0o600); werr != nil {
			t.Fatal(werr)
		}
	}
	readMaxTokens := func() uint64 {
		t.Helper()
		raw, rerr := os.ReadFile(modelsPath)
		if rerr != nil {
			t.Fatal(rerr)
		}
		var doc piModelsFile
		if uerr := json.Unmarshal(raw, &doc); uerr != nil {
			t.Fatal(uerr)
		}
		return doc.Providers[spec.Provider].Models[0].MaxTokens
	}

	// Step 1: User manually sets maxTokens = 2345 BEFORE enabling any preset.
	setManualMaxTokens(2345)

	// Step 2: Enable preset max_tokens = 1234 -> models.json updates to 1234.
	caps := ResolveModelPresetCapabilities("llama.cpp", true, 24<<30, 65536, spec.ModelID)
	if _, _, err := store.Set(spec.ModelID, ModelPreset{MaxTokens: presetUint64Ptr(1234)}, caps); err != nil {
		t.Fatal(err)
	}
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, spec.PiModel); err != nil {
		t.Fatalf("SyncLocalPiProfile(preset 1234): %v", err)
	}
	if got := readMaxTokens(); got != 1234 {
		t.Fatalf("expected preset maxTokens=1234, got %d", got)
	}

	// Step 3: Clear preset -> MUST restore pre-preset manual maxTokens = 2345!
	if _, err := store.Delete(spec.ModelID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, spec.PiModel); err != nil {
		t.Fatalf("SyncLocalPiProfile(post-delete restore manual): %v", err)
	}
	if got := readMaxTokens(); got != 2345 {
		t.Fatalf("expected prior manual maxTokens=2345 restored after preset clear, got %d", got)
	}

	// Step 4: Enable preset 1234 again, then user hand-edits models.json to 3456
	// while preset is active, then clear preset -> MUST preserve newer edit 3456!
	if _, _, err := store.Set(spec.ModelID, ModelPreset{MaxTokens: presetUint64Ptr(1234)}, caps); err != nil {
		t.Fatal(err)
	}
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, spec.PiModel); err != nil {
		t.Fatal(err)
	}
	setManualMaxTokens(3456)
	if _, err := store.Delete(spec.ModelID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, spec.PiModel); err != nil {
		t.Fatal(err)
	}
	if got := readMaxTokens(); got != 3456 {
		t.Fatalf("expected newer post-preset manual maxTokens=3456 preserved, got %d", got)
	}

	// Step 5 (P2-4): Corrupt tracking file (bad JSON and 0-byte) must propagate errors.
	trackerPath := filepath.Join(piDir, presetAppliedMaxTokensFileName)
	if err := os.WriteFile(trackerPath, []byte(`{corrupt`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, spec.PiModel); err == nil {
		t.Fatal("expected SyncLocalPiProfile to propagate corrupt tracker file error")
	}
	if err := os.WriteFile(trackerPath, []byte{}, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, spec.PiModel); err == nil {
		t.Fatal("expected SyncLocalPiProfile to propagate 0-byte tracker file error")
	}

	// Step 6 (P2-4): Unwritable tracking path (directory) must propagate write error.
	if err := os.Remove(trackerPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(trackerPath, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.Set(spec.ModelID, ModelPreset{MaxTokens: presetUint64Ptr(1234)}, caps); err != nil {
		t.Fatal(err)
	}
	if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, spec.PiModel); err == nil {
		t.Fatal("expected SyncLocalPiProfile to fail when tracker path is a directory")
	}
}

func TestModelPresetStoreKeySeqIsBounded(t *testing.T) {
	// Regression for P3-1: keySeq must remain bounded under unbounded unique
	// model keys while keeping latest sequence numbers monotonic.
	store := NewModelPresetStore(t.TempDir(), nil)
	store.mu.Lock()
	store.maxKeySeqEntries = 32
	store.mu.Unlock()

	for i := 0; i < 200; i++ {
		if _, err := store.Delete(fmt.Sprintf("ephemeral-model-%04d:4bit", i)); err != nil {
			t.Fatalf("Delete %d: %v", i, err)
		}
	}
	store.mu.Lock()
	count := len(store.keySeq)
	seqCounter := store.seqCounter
	store.mu.Unlock()
	if count > 32 {
		t.Fatalf("keySeq grew past bound: got %d, want <= 32", count)
	}
	if seqCounter < 200 {
		t.Fatalf("expected monotonic seqCounter >= 200, got %d", seqCounter)
	}
}
