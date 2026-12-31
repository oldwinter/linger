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
	"net/url"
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

func newForwardingHTTPClientForFakeOMLX(t *testing.T, srv *httptest.Server) *http.Client {
	t.Helper()
	target, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse httptest url %q: %v", srv.URL, err)
	}
	base := srv.Client().Transport
	if base == nil {
		base = http.DefaultTransport
	}
	return &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			cloned := r.Clone(r.Context())
			cloned.URL.Scheme = target.Scheme
			cloned.URL.Host = target.Host
			cloned.Host = target.Host
			return base.RoundTrip(cloned)
		}),
	}
}

func TestModelPresetStoreAtomicPersistenceAndPermissions(t *testing.T) {
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
	// Regression for P1 #6: if applying memory/KV limits fails before load
	// (e.g., running backend cannot restart under autoRestart=true or corrupt
	// presets file), Act(ActionLoad) MUST fail closed and NEVER call LoadModel.
	stateDir := t.TempDir()
	var loadPOSTCount atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/health":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.URL.Path == "/admin/api/activity":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"active_requests":0}`))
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
		BinaryPath:            filepath.Join(stateDir, "missing-omlx"),
		Host:                  "127.0.0.1",
		Port:                  freeLoopbackPort(t),
		HTTPClient:            newForwardingHTTPClientForFakeOMLX(t, srv),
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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

func TestR3P1_1_CaseInsensitiveStateDirAliasSharesStoreAnd20ConcurrentPuts(t *testing.T) {
	t.Parallel()
	base := t.TempDir()
	upperDir := filepath.Join(base, "State")
	lowerDir := filepath.Join(base, "state")
	if err := os.MkdirAll(upperDir, 0o700); err != nil {
		t.Fatal(err)
	}
	upperInfo, err := os.Stat(upperDir)
	if err != nil {
		t.Fatal(err)
	}
	lowerInfo, lowerErr := os.Stat(lowerDir)
	caseInsensitive := lowerErr == nil && os.SameFile(upperInfo, lowerInfo)

	storeA := NewModelPresetStore(upperDir, nil)
	storeB := NewModelPresetStore(lowerDir, nil)
	if caseInsensitive {
		if storeA != storeB {
			t.Fatalf("expected case-insensitive aliases %q and %q to share one store pointer", upperDir, lowerDir)
		}
	} else {
		if storeA == storeB {
			t.Fatalf("case-sensitive volume must not merge distinct directories %q and %q", upperDir, lowerDir)
		}
		return
	}

	hA := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir:              upperDir,
		StandaloneManagedOMLX: true,
	})
	hB := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir:              lowerDir,
		StandaloneManagedOMLX: true,
	})

	const total = 20
	var wg sync.WaitGroup
	errs := make(chan error, total)
	for i := 0; i < total; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			id := fmt.Sprintf("case-alias-model-%02d:4bit", idx)
			body := fmt.Sprintf(`{"model_id":%q,"engine":"omlx","preset":{"max_tokens":%d}}`, id, 1000+idx)
			req := httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(body))
			rec := httptest.NewRecorder()
			if idx%2 == 0 {
				hA.ServeHTTP(rec, req)
			} else {
				hB.ServeHTTP(rec, req)
			}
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

	for i := 0; i < total; i++ {
		id := fmt.Sprintf("case-alias-model-%02d:4bit", i)
		rec := httptest.NewRecorder()
		hB.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/local-models/presets?model_id="+id+"&engine=omlx", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s status=%d body=%s", id, rec.Code, rec.Body.String())
		}
		var env struct {
			OK   bool            `json:"ok"`
			Data ModelPresetView `json:"data"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil || !env.OK {
			t.Fatalf("decode GET %s: %v", id, err)
		}
		if env.Data.Preset == nil || env.Data.Preset.MaxTokens == nil || *env.Data.Preset.MaxTokens != uint64(1000+i) {
			t.Fatalf("lost write for %s across case aliases: got %+v", id, env.Data.Preset)
		}
	}

	// Late directory creation reconciliation: both stores constructed BEFORE
	// either "LateState" or "latestate" exists on disk must still unify on first write.
	lateUpper := filepath.Join(base, "LateState")
	lateLower := filepath.Join(base, "latestate")
	lateA := NewModelPresetStore(lateUpper, nil)
	lateB := NewModelPresetStore(lateLower, nil)
	lateCaps := ResolveModelPresetCapabilities(EngineOMLX, true, 24<<30, 65536, "late-model:4bit")
	var lateWG sync.WaitGroup
	lateErrs := make(chan error, total)
	for i := 0; i < total; i++ {
		lateWG.Add(1)
		go func(idx int) {
			defer lateWG.Done()
			id := fmt.Sprintf("late-alias-%02d:4bit", idx)
			st := lateA
			if idx%2 == 1 {
				st = lateB
			}
			if _, _, err := st.Set(id, ModelPreset{MaxTokens: presetUint64Ptr(uint64(2000 + idx))}, lateCaps); err != nil {
				lateErrs <- err
			}
		}(i)
	}
	lateWG.Wait()
	close(lateErrs)
	for err := range lateErrs {
		t.Fatal(err)
	}
	doc, err := lateB.List()
	if err != nil {
		t.Fatalf("lateB.List: %v", err)
	}
	if len(doc.Presets) != total {
		t.Fatalf("expected %d presets after late-dir case-alias concurrent writes, got %d", total, len(doc.Presets))
	}

	// Leaf presets file symlink MUST still be rejected.
	symState := filepath.Join(base, "SymLeaf")
	if err := os.MkdirAll(filepath.Join(symState, "local-models"), 0o700); err != nil {
		t.Fatal(err)
	}
	targetFile := filepath.Join(base, "outside.json")
	if err := os.WriteFile(targetFile, []byte(`{"version":1,"presets":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(targetFile, ModelPresetsFilePath(symState)); err != nil {
		t.Fatal(err)
	}
	if _, err := NewModelPresetStore(symState, nil).List(); err == nil {
		t.Fatal("expected symlink leaf presets file to be rejected")
	}
}

func TestR3P1_2_ConcurrentImmediatePutsSameModelNeverCommitUnconfirmedOnDouble500(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	var (
		blockFirstLoad atomic.Bool
		failAllLoads   atomic.Bool
		firstEntered   = make(chan struct{}, 1)
		releaseFirst   = make(chan struct{})
	)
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
			if blockFirstLoad.CompareAndSwap(true, false) {
				select {
				case firstEntered <- struct{}{}:
				default:
				}
				<-releaseFirst
			}
			if failAllLoads.Load() {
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
		t.Fatal(err)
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

	snap := lib.Snapshot()
	if snap == nil || len(snap.Models) == 0 {
		t.Fatal("expected discovered model")
	}
	modelID := snap.Models[0].ID
	piModel := snap.Models[0].PiModel

	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
	})

	// 1. Commit baseline max_tokens=1111 cleanly.
	recInit := httptest.NewRecorder()
	handler.ServeHTTP(recInit, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(`{"model_id":"`+modelID+`","apply_now":true,"preset":{"max_tokens":1111}}`),
	))
	if recInit.Code != http.StatusOK {
		t.Fatalf("baseline PUT 1111 failed: %d %s", recInit.Code, recInit.Body.String())
	}

	// 2. Block A (2222) inside /load and fail both A and B (3333).
	blockFirstLoad.Store(true)
	failAllLoads.Store(true)

	recA := httptest.NewRecorder()
	doneA := make(chan struct{})
	go func() {
		defer close(doneA)
		handler.ServeHTTP(recA, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelID+`","apply_now":true,"preset":{"max_tokens":2222}}`),
		))
	}()

	select {
	case <-firstEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for A to enter /load")
	}

	recB := httptest.NewRecorder()
	doneB := make(chan struct{})
	go func() {
		defer close(doneB)
		handler.ServeHTTP(recB, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelID+`","apply_now":true,"preset":{"max_tokens":3333}}`),
		))
	}()

	// Give B time to hit the per-model immediate transaction lock: B must NOT
	// mutate activeLoadedPresets while A is in flight.
	time.Sleep(80 * time.Millisecond)
	if active, ok := lib.PresetForRuntimeModel(piModel); !ok || active.MaxTokens == nil || *active.MaxTokens != 1111 {
		t.Fatalf("active runtime preset mutated before A completed: ok=%v active=%+v", ok, active)
	}

	close(releaseFirst)
	<-doneA
	<-doneB

	if recA.Code != http.StatusInternalServerError || recB.Code != http.StatusInternalServerError {
		t.Fatalf("expected both A and B to return 500, got A=%d (%s), B=%d (%s)", recA.Code, recA.Body.String(), recB.Code, recB.Body.String())
	}

	// Disk, runtime lookup, AND Pi models.json MUST all remain 1111.
	saved, exists, err := lib.PresetStore().Get(modelID)
	if err != nil || !exists || saved.MaxTokens == nil || *saved.MaxTokens != 1111 {
		t.Fatalf("disk preset corrupted after double 500: exists=%v err=%v saved=%+v", exists, err, saved)
	}
	if active, ok := lib.PresetForRuntimeModel(piModel); !ok || active.MaxTokens == nil || *active.MaxTokens != 1111 {
		t.Fatalf("runtime preset corrupted after double 500: ok=%v active=%+v", ok, active)
	}
	modelsBytes, err := os.ReadFile(filepath.Join(ManagedPiDir(stateDir), "models.json"))
	if err != nil {
		t.Fatalf("read models.json: %v", err)
	}
	var modelsDoc struct {
		Providers map[string]struct {
			Models []struct {
				MaxTokens uint64 `json:"maxTokens"`
			} `json:"models"`
		} `json:"providers"`
	}
	if err := json.Unmarshal(modelsBytes, &modelsDoc); err != nil {
		t.Fatalf("parse models.json: %v", err)
	}
	for _, prov := range modelsDoc.Providers {
		for _, m := range prov.Models {
			if m.MaxTokens != 1111 {
				t.Fatalf("Pi models.json corrupted after double 500: got maxTokens=%d, want 1111", m.MaxTokens)
			}
		}
	}
}

func TestR3P1_3_FirstImmediatePutFailureRollsBackPiWithoutReadingFailedDisk(t *testing.T) {
	t.Parallel()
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
		case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"error":"load failed"}`))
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
		t.Fatal(err)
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

	snap := lib.Snapshot()
	if snap == nil || len(snap.Models) == 0 {
		t.Fatal("expected discovered loaded model")
	}
	modelID := snap.Models[0].ID

	readPiModel := func() (uint64, uint64) {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join(ManagedPiDir(stateDir), "models.json"))
		if err != nil {
			t.Fatalf("read models.json: %v", err)
		}
		var doc struct {
			Providers map[string]struct {
				Models []struct {
					ContextWindow uint64 `json:"contextWindow"`
					MaxTokens     uint64 `json:"maxTokens"`
				} `json:"models"`
			} `json:"providers"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("unmarshal models.json: %v", err)
		}
		for _, p := range doc.Providers {
			if len(p.Models) > 0 {
				return p.Models[0].ContextWindow, p.Models[0].MaxTokens
			}
		}
		t.Fatal("no provider model found in models.json")
		return 0, 0
	}

	initCtx, initMax := readPiModel()
	if initCtx != 32768 {
		t.Fatalf("expected initial Pi contextWindow=32768, got %d", initCtx)
	}

	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
	})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(`{"model_id":"`+modelID+`","apply_now":true,"preset":{"context_length":8192,"max_tokens":1111}}`),
	))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 on first immediate PUT failure, got %d %s", rec.Code, rec.Body.String())
	}

	if _, exists, err := lib.PresetStore().Get(modelID); err != nil || exists {
		t.Fatalf("expected disk preset rolled back to absent, exists=%v err=%v", exists, err)
	}
	if _, ok := backend.ModelContextPreset(modelID); ok {
		t.Fatal("expected oMLX per-model context preset cleared on rollback")
	}
	afterCtx, afterMax := readPiModel()
	if afterCtx != initCtx || afterMax != initMax {
		t.Fatalf("Pi models.json poisoned by rejected first PUT: got %d/%d, want %d/%d", afterCtx, afterMax, initCtx, initMax)
	}
}

func TestR3P1_4_PartialGlobalTuningPatchesPreservePureGlobalBaselineAfterModelOverride(t *testing.T) {
	t.Parallel()
	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            "/usr/local/bin/omlx",
		BaseURL:               "http://127.0.0.1:18000",
		TotalMemoryBytes:      24 << 30,
		MemoryGuardGB:         15,
		HotCacheMaxSize:       "1GB",
		PagedSSDCacheMaxSize:  "32GB",
		MaxConcurrentRequests: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	backend.mu.Lock()
	backend.running = true
	backend.mu.Unlock()

	restartOpts := OMLXRestartTuningOptions{
		ActiveRequests: func(context.Context) (int, error) { return 0, nil },
		StopFn:         func(context.Context) error { return nil },
		StartFn:        func(context.Context, OMLXConfig, map[string]string) error { return nil },
		HealthFn:       func(context.Context) bool { return true },
	}

	// 1. Set global memory guard to 9 GB (Hot=1GB, SSD=32GB, Conc=1).
	if err := backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
		MemoryGuardGB: presetIntPtr(9),
	}, restartOpts); err != nil {
		t.Fatalf("set global 9GB: %v", err)
	}

	// 2. Load Model A with per-model override 18GB / 4GB / 8GB.
	presetA := &ModelPreset{
		MemoryGuardGB:        presetIntPtr(18),
		HotCacheMaxSize:      "4GB",
		PagedSSDCacheMaxSize: "8GB",
	}
	if err := backend.ApplyEffectivePresetBeforeLoad(context.Background(), nil, "model-a:4bit", presetA, true, restartOpts); err != nil {
		t.Fatalf("apply preset A: %v", err)
	}

	// 3. Patch ONLY global MaxConcurrentRequests=3 while Model A is loaded.
	if err := backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
		MaxConcurrentRequests: presetIntPtr(3),
	}, restartOpts); err != nil {
		t.Fatalf("patch global concurrency=3: %v", err)
	}

	// Pure global baseline MUST retain 9GB / 1GB / 32GB (plus new concurrency=3).
	base := backend.DefaultMemoryGuard()
	if base.MaxConcurrentRequests != 3 || base.LimitGB != 9 || base.HotCacheMaxSize != "1GB" || base.PagedSSDCacheMaxSize != "32GB" {
		t.Fatalf("model A override leaked into globalBaselineGuard: %+v", base)
	}
	// Running process keeps A's 18/4/8 while applying new concurrency=3.
	cur := backend.CurrentRestartTuning()
	if cur.MaxConcurrentRequests != 3 || cur.MemoryGuardGB != 18 || cur.HotCacheMaxSize != "4GB" || cur.PagedSSDCacheMaxSize != "8GB" {
		t.Fatalf("unexpected live process tuning while A loaded: %+v", cur)
	}

	// 4. Load no-preset Model B -> MUST revert process to pure global 3 / 9GB / 1GB / 32GB.
	if err := backend.ApplyEffectivePresetBeforeLoad(context.Background(), nil, "model-b:4bit", nil, true, restartOpts); err != nil {
		t.Fatalf("load no-preset B: %v", err)
	}
	curB := backend.CurrentRestartTuning()
	if curB.MaxConcurrentRequests != 3 || curB.MemoryGuardGB != 9 || curB.HotCacheMaxSize != "1GB" || curB.PagedSSDCacheMaxSize != "32GB" {
		t.Fatalf("no-preset B inherited model A override instead of pure global baseline: %+v", curB)
	}

	// 5. Verify each remaining single-field global patch (HotCacheMaxSize, PagedSSDCacheMaxSize, MemoryGuardGB)
	// never leaks unrelated A overrides into globalBaselineGuard.
	if err := backend.ApplyEffectivePresetBeforeLoad(context.Background(), nil, "model-a:4bit", presetA, true, restartOpts); err != nil {
		t.Fatal(err)
	}
	hot2 := "2GB"
	if err := backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{HotCacheMaxSize: &hot2}, restartOpts); err != nil {
		t.Fatal(err)
	}
	if g := backend.DefaultMemoryGuard(); g.LimitGB != 9 || g.HotCacheMaxSize != "2GB" || g.PagedSSDCacheMaxSize != "32GB" {
		t.Fatalf("single-field HotCache patch leaked model A overrides: %+v", g)
	}
	ssd16 := "16GB"
	if err := backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{PagedSSDCacheMaxSize: &ssd16}, restartOpts); err != nil {
		t.Fatal(err)
	}
	if g := backend.DefaultMemoryGuard(); g.LimitGB != 9 || g.HotCacheMaxSize != "2GB" || g.PagedSSDCacheMaxSize != "16GB" {
		t.Fatalf("single-field SSD patch leaked model A overrides: %+v", g)
	}
}

func TestR3P1_5_GlobalClearRollback1025ItemsRestoresAllAndProtectsConcurrentWrites(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	store := NewModelPresetStore(stateDir, nil)

	// Write a 1,025-entry presets document (~52 KB) directly via store format.
	const total = 1025
	doc := ModelPresetFile{
		Version: ModelPresetsSchemaVersion,
		Presets: make(map[string]ModelPreset, total),
	}
	for i := 0; i < total; i++ {
		id := fmt.Sprintf("m%04d:4b", i)
		v := uint64(1024 + (i % 512))
		doc.Presets[id] = ModelPreset{MaxTokens: &v}
	}
	store.mu.Lock()
	if err := store.writeLocked(doc); err != nil {
		store.mu.Unlock()
		t.Fatalf("seed 1025 presets: %v", err)
	}
	store.mu.Unlock()

	clearedIDs, restore, err := store.SnapshotAndClearWithIDs("")
	if err != nil {
		t.Fatalf("SnapshotAndClearWithIDs: %v", err)
	}
	if len(clearedIDs) != total {
		t.Fatalf("expected %d cleared IDs, got %d", total, len(clearedIDs))
	}
	if err := restore(); err != nil {
		t.Fatalf("restore 1025 presets: %v", err)
	}
	after, err := store.List()
	if err != nil {
		t.Fatalf("List after restore: %v", err)
	}
	if len(after.Presets) != total {
		t.Fatalf("expected all %d presets restored after global rollback, got %d", total, len(after.Presets))
	}

	// Cross-threshold test with low maxKeySeqEntries + concurrent PUT and DELETE:
	// untouched entries restore 100%, while newer PUT is preserved and newer DELETE is not resurrected.
	smallDir := t.TempDir()
	smallStore := NewModelPresetStore(smallDir, nil)
	smallStore.mu.Lock()
	smallStore.maxKeySeqEntries = 32
	smallStore.mu.Unlock()
	caps := ResolveModelPresetCapabilities("llama.cpp", true, 24<<30, 65536, "k00:4b")
	for i := 0; i < 40; i++ {
		if _, _, err := smallStore.Set(fmt.Sprintf("k%02d:4b", i), ModelPreset{MaxTokens: presetUint64Ptr(uint64(1000 + i))}, caps); err != nil {
			t.Fatalf("seed k%02d: %v", i, err)
		}
	}
	clearedSmall, restoreSmall, err := smallStore.SnapshotAndClearWithIDs("")
	if err != nil || len(clearedSmall) != 40 {
		t.Fatalf("small global clear: len=%d err=%v", len(clearedSmall), err)
	}
	// Concurrent PUT to k01 and concurrent no-op DELETE to k02 while global clear is in flight.
	if _, _, err := smallStore.Set("k01:4b", ModelPreset{MaxTokens: presetUint64Ptr(9999)}, caps); err != nil {
		t.Fatal(err)
	}
	if _, err := smallStore.Delete("k02:4b"); err != nil {
		t.Fatal(err)
	}
	if err := restoreSmall(); err != nil {
		t.Fatalf("restoreSmall: %v", err)
	}
	finalSmall, err := smallStore.List()
	if err != nil {
		t.Fatal(err)
	}
	if len(finalSmall.Presets) != 39 {
		t.Fatalf("expected 39 presets (38 restored + k01 new write, k02 stayed deleted), got %d", len(finalSmall.Presets))
	}
	if got := finalSmall.Presets["k01:4b"]; got.MaxTokens == nil || *got.MaxTokens != 9999 {
		t.Fatalf("concurrent PUT to k01 overwritten by global rollback: %+v", got)
	}
	if _, resurrected := finalSmall.Presets["k02:4b"]; resurrected {
		t.Fatal("concurrent DELETE to k02 was resurrected by global rollback")
	}
}

func TestR3P1_6_GlobalDeferredDeleteFreezesLoadedManagedModelsBeforeClearingDisk(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"qwen3-8b-4bit"}]}`))
		case "/admin/api/models":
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
		t.Fatal(err)
	}
	lib := New(Options{
		StateDirectory:    stateDir,
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)

	// Seed preset 1234 on disk BEFORE initial Refresh discovers the already-loaded model.
	modelID := "qwen3-8b-4bit"
	caps := ResolveModelPresetCapabilities(EngineOMLX, true, 24<<30, 32768, modelID)
	if _, _, err := NewModelPresetStore(stateDir, nil).Set(modelID, ModelPreset{MaxTokens: presetUint64Ptr(1234)}, caps); err != nil {
		t.Fatal(err)
	}
	lib.Refresh(context.Background())

	snap := lib.Snapshot()
	if snap == nil || len(snap.Models) == 0 || snap.Models[0].ID != modelID {
		t.Fatalf("expected discovered loaded model %q, got %+v", modelID, snap)
	}
	piModel := snap.Models[0].PiModel

	// Global deferred DELETE (empty model_id, apply_now=false).
	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
	})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/v1/local-models/presets?apply_now=false", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("global deferred DELETE failed: %d %s", rec.Code, rec.Body.String())
	}

	// Disk is cleared, yet runtime lookup AND post-Refresh Pi models.json MUST keep 1234 until reload.
	if _, exists, err := lib.PresetStore().Get(modelID); err != nil || exists {
		t.Fatalf("expected disk preset cleared, exists=%v err=%v", exists, err)
	}
	if active, ok := lib.PresetForRuntimeModel(piModel); !ok || active.MaxTokens == nil || *active.MaxTokens != 1234 {
		t.Fatalf("global deferred DELETE altered active runtime preset before reload: ok=%v active=%+v", ok, active)
	}
	lib.Refresh(context.Background())
	raw, err := os.ReadFile(filepath.Join(ManagedPiDir(stateDir), "models.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"maxTokens": 1234`) {
		t.Fatalf("global deferred DELETE changed Pi models.json before reload:\n%s", string(raw))
	}
}

func TestR3P1_7_ZeroBytePresetsFileFailsClosedBeforeLegacyToolLoadOrReload(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	modelID := "qwen3-4b:Q4_K_M"
	fake.write("status.json", status(model(modelID, "loaded")))
	fake.script("unload", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(modelID)}},
		StatusAfter: statusJSON(model(modelID, "idle")),
	})
	fake.script("load", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(modelID)}},
		StatusAfter: statusJSON(model(modelID, "loaded")),
	})
	lib := New(Options{
		Tool:              &fake.tool,
		Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())
	if row := modelState(*lib.Snapshot(), modelID); row == nil || row.State != "loaded" {
		t.Fatalf("expected loaded fake tool row for %s, got %+v", modelID, row)
	}

	// Truncate an existing presets file to 0 bytes.
	presetPath := ModelPresetsFilePath(fake.tool.StateDirectory)
	if err := os.MkdirAll(filepath.Dir(presetPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(presetPath, []byte{}, 0o600); err != nil {
		t.Fatal(err)
	}

	if err := lib.ReloadAndWaitLoaded(context.Background(), modelID, 5*time.Second); err == nil {
		t.Fatal("expected ReloadAndWaitLoaded to fail closed on 0-byte presets file")
	}
	if loads := callsWithPrefix(fake, "load "); len(loads) != 0 {
		t.Fatalf("legacy reload spawned child process despite 0-byte presets file: %v", loads)
	}

	// Ordinary Act(ActionLoad) must also fail closed with zero child spawns.
	refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: modelID}, time.Now().Add(5*time.Second))
	if !answered || refusal == nil {
		t.Fatalf("expected Act(ActionLoad) refusal on 0-byte presets file, got refusal=%+v answered=%v", refusal, answered)
	}
	if loads := callsWithPrefix(fake, "load "); len(loads) != 0 {
		t.Fatalf("legacy Act(ActionLoad) spawned child process despite 0-byte presets file: %v", loads)
	}
}

func TestR3P2_2_CorruptPiTrackerFailsExplicitImmediatePutAndRollsBack(t *testing.T) {
	t.Parallel()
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
		t.Fatal(err)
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

	snap := lib.Snapshot()
	if snap == nil || len(snap.Models) == 0 {
		t.Fatal("expected discovered loaded model")
	}
	modelID := snap.Models[0].ID
	piModel := snap.Models[0].PiModel

	// Corrupt Pi tracker with a single opening brace.
	trackerPath := filepath.Join(ManagedPiDir(stateDir), presetAppliedMaxTokensFileName)
	if err := os.WriteFile(trackerPath, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}

	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
	})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(`{"model_id":"`+modelID+`","apply_now":true,"preset":{"context_length":8192,"max_tokens":1111}}`),
	))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected HTTP 500 when Pi tracker is corrupt, got %d %s", rec.Code, rec.Body.String())
	}
	if _, exists, err := lib.PresetStore().Get(modelID); err != nil || exists {
		t.Fatalf("expected disk preset rolled back after Pi sync failure, exists=%v err=%v", exists, err)
	}
	if active, ok := lib.PresetForRuntimeModel(piModel); ok {
		t.Fatalf("expected frozen preset rolled back after Pi sync failure, got %+v", active)
	}
	if _, ok := backend.ModelContextPreset(modelID); ok {
		t.Fatal("expected oMLX per-model context preset rolled back after Pi sync failure")
	}
}

func TestR3P2_3_PiTracker380LongIDsSymmetricReadWriteLimit(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	store := NewModelPresetStore(stateDir, nil)
	const count = 380
	specs := make([]DirectPiModelSpec, 0, count)
	doc := ModelPresetFile{
		Version: ModelPresetsSchemaVersion,
		Presets: make(map[string]ModelPreset, count),
	}
	maxTok := uint64(1234)
	for i := 0; i < count; i++ {
		// 85-character valid model ID.
		id := fmt.Sprintf("long-org-model-identifier-for-tracker-symmetry-capacity-check-%04d-%s:q4km", i, strings.Repeat("a", 13))
		prov := localPiProviderID(fmt.Sprintf("p%03d", i))
		specs = append(specs, DirectPiModelSpec{
			Provider:      prov,
			Model:         id,
			ModelID:       id,
			PiModel:       prov + "/" + id,
			BaseURL:       "http://127.0.0.1:18080/v1",
			API:           "openai-completions",
			Engine:        "llama.cpp",
			ContextTokens: 32768,
		})
		doc.Presets[id] = ModelPreset{MaxTokens: &maxTok}
	}
	store.mu.Lock()
	if err := store.writeLocked(doc); err != nil {
		store.mu.Unlock()
		t.Fatalf("seed 380 presets: %v", err)
	}
	store.mu.Unlock()

	if _, _, err := SyncLocalPiProfile(stateDir, specs, specs[0].PiModel); err != nil {
		t.Fatalf("first SyncLocalPiProfile(380 IDs): %v", err)
	}
	// Second sync MUST read back the tracker file written by the first sync cleanly.
	if _, _, err := SyncLocalPiProfile(stateDir, specs, specs[0].PiModel); err != nil {
		t.Fatalf("second SyncLocalPiProfile(380 IDs) failed reading own tracker: %v", err)
	}

	// Pre-write check must reject writing a tracker exceeding maxPresetAppliedMaxTokensBytes.
	oversized := make(map[string]presetAppliedMaxTokensEntry, 4500)
	for i := 0; i < 4500; i++ {
		key := fmt.Sprintf("localmodels-lib-oversized-provider-%04d/%s", i, strings.Repeat("x", 90))
		oversized[key] = presetAppliedMaxTokensEntry{Applied: 1234, PreviousManual: 2345}
	}
	if err := writePresetAppliedMaxTokens(ManagedPiDir(stateDir), oversized); err == nil {
		t.Fatal("expected writePresetAppliedMaxTokens to reject oversized tracker before writing")
	}
	// Previously valid tracker on disk must remain readable after rejected oversized write.
	if _, _, _, err := readPresetAppliedMaxTokens(ManagedPiDir(stateDir)); err != nil {
		t.Fatalf("existing tracker corrupted after rejected oversized write: %v", err)
	}
}

func TestR3P2_4_UnloadThenClearRestoresPrePresetManualMaxTokensBothPaths(t *testing.T) {
	t.Parallel()
	runPath := func(t *testing.T, clearWhileUnloaded bool) {
		t.Helper()
		stateDir := t.TempDir()
		spec := DirectPiModelSpec{
			Provider:      "localmodels-lib-unload-restore",
			Model:         "qwen3-8b:Q4_K_M",
			ModelID:       "qwen3-8b:Q4_K_M",
			PiModel:       "localmodels-lib-unload-restore/qwen3-8b:Q4_K_M",
			BaseURL:       "http://127.0.0.1:18080/v1",
			API:           "openai-completions",
			Engine:        "llama.cpp",
			ContextTokens: 65536,
		}
		piDir, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, spec.PiModel)
		if err != nil {
			t.Fatal(err)
		}
		modelsPath := filepath.Join(piDir, "models.json")
		readMaxTokens := func() uint64 {
			raw, err := os.ReadFile(modelsPath)
			if err != nil {
				t.Fatal(err)
			}
			var doc struct {
				Providers map[string]struct {
					Models []struct {
						MaxTokens uint64 `json:"maxTokens"`
					} `json:"models"`
				} `json:"providers"`
			}
			if err := json.Unmarshal(raw, &doc); err != nil {
				t.Fatal(err)
			}
			return doc.Providers[spec.Provider].Models[0].MaxTokens
		}
		// 1. Hand-edit Pi maxTokens = 2345.
		raw, err := os.ReadFile(modelsPath)
		if err != nil {
			t.Fatal(err)
		}
		var rawDoc map[string]any
		if err := json.Unmarshal(raw, &rawDoc); err != nil {
			t.Fatal(err)
		}
		rawDoc["providers"].(map[string]any)[spec.Provider].(map[string]any)["models"].([]any)[0].(map[string]any)["maxTokens"] = 2345
		enc, _ := json.MarshalIndent(rawDoc, "", "  ")
		if err := os.WriteFile(modelsPath, append(enc, '\n'), 0o600); err != nil {
			t.Fatal(err)
		}

		// 2. Apply preset max_tokens=1234.
		store := NewModelPresetStore(stateDir, nil)
		caps := ResolveModelPresetCapabilities("llama.cpp", true, 24<<30, 65536, spec.ModelID)
		if _, _, err := store.Set(spec.ModelID, ModelPreset{MaxTokens: presetUint64Ptr(1234)}, caps); err != nil {
			t.Fatal(err)
		}
		if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, spec.PiModel); err != nil {
			t.Fatal(err)
		}
		if got := readMaxTokens(); got != 1234 {
			t.Fatalf("expected 1234 while preset active, got %d", got)
		}

		// 3. Simulate unload with empty specs.
		if _, _, err := SyncLocalPiProfile(stateDir, nil, ""); err != nil {
			t.Fatal(err)
		}

		if clearWhileUnloaded {
			// Path A: clear preset while unloaded, then reload.
			if _, err := store.Delete(spec.ModelID); err != nil {
				t.Fatal(err)
			}
			if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, spec.PiModel); err != nil {
				t.Fatal(err)
			}
		} else {
			// Path B: reload with preset still active, then clear preset.
			if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, spec.PiModel); err != nil {
				t.Fatal(err)
			}
			if got := readMaxTokens(); got != 1234 {
				t.Fatalf("expected 1234 after reload with preset still active, got %d", got)
			}
			if _, err := store.Delete(spec.ModelID); err != nil {
				t.Fatal(err)
			}
			if _, _, err := SyncLocalPiProfile(stateDir, []DirectPiModelSpec{spec}, spec.PiModel); err != nil {
				t.Fatal(err)
			}
		}

		if got := readMaxTokens(); got != 2345 {
			t.Fatalf("clearWhileUnloaded=%v: expected pre-preset manual maxTokens=2345 restored, got %d", clearWhileUnloaded, got)
		}
	}

	t.Run("clear_while_unloaded_then_reload", func(t *testing.T) { runPath(t, true) })
	t.Run("reload_then_clear", func(t *testing.T) { runPath(t, false) })
}

func TestR3P2_6_MultiBackendMixedManagedAndExternalOMLXEnforcesPerProducerOwnership(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	newMockOMLXServer := func(servedID string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/models":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"data": []map[string]any{{"id": servedID}},
				})
			case "/admin/api/models":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"models": []map[string]any{{
						"id":             servedID,
						"loaded":         true,
						"context_length": 32768,
					}},
				})
			default:
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{}`))
			}
		}))
	}

	srvManaged := newMockOMLXServer("managed-qwen-8b")
	defer srvManaged.Close()
	srvExternal := newMockOMLXServer("external-qwen-8b")
	defer srvExternal.Close()

	managedBackend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            "/usr/local/bin/omlx",
		BaseURL:               srvManaged.URL,
		TotalMemoryBytes:      24 << 30,
		MemoryGuardGB:         15,
		HotCacheMaxSize:       "1GB",
		PagedSSDCacheMaxSize:  "32GB",
		MaxConcurrentRequests: 2,
	})
	if err != nil {
		t.Fatal(err)
	}
	externalBackend, err := NewOMLXBackend(OMLXConfig{
		// Empty BinaryPath => externally managed attached read-only oMLX.
		BaseURL:          srvExternal.URL,
		TotalMemoryBytes: 24 << 30,
	})
	if err != nil {
		t.Fatal(err)
	}

	lib := New(Options{
		StateDirectory:    stateDir,
		Backends:          []LocalModelBackend{managedBackend, externalBackend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	specs := lib.Specs()
	if len(specs) != 2 {
		t.Fatalf("expected 2 loaded specs across managed+external oMLX backends, got %d", len(specs))
	}
	var managedSpec, externalSpec *DirectPiModelSpec
	for i := range specs {
		switch specs[i].Model {
		case "managed-qwen-8b":
			managedSpec = &specs[i]
		case "external-qwen-8b":
			externalSpec = &specs[i]
		}
	}
	if managedSpec == nil || externalSpec == nil {
		t.Fatalf("missing expected specs: %+v", specs)
	}
	if managedSpec.Managed == nil || !*managedSpec.Managed {
		t.Fatalf("expected managed oMLX spec Managed=true, got %v", managedSpec.Managed)
	}
	if externalSpec.Managed == nil || *externalSpec.Managed {
		t.Fatalf("external oMLX spec inherited Managed=true from sibling managed backend: %v", externalSpec.Managed)
	}

	// Forged engine=llama.cpp PUT and DELETE against the external oMLX model MUST return 400 read_only_engine.
	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
	})
	recPut := httptest.NewRecorder()
	handler.ServeHTTP(recPut, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(`{"model_id":"`+externalSpec.ModelID+`","engine":"llama.cpp","preset":{"context_length":8192,"max_tokens":1234}}`),
	))
	if recPut.Code != http.StatusBadRequest || !strings.Contains(recPut.Body.String(), "read_only_engine") {
		t.Fatalf("expected 400 read_only_engine for external oMLX PUT, got %d %s", recPut.Code, recPut.Body.String())
	}
	recDel := httptest.NewRecorder()
	handler.ServeHTTP(recDel, httptest.NewRequest(
		http.MethodDelete,
		"/v1/local-models/presets?model_id="+externalSpec.ModelID+"&engine=llama.cpp",
		nil,
	))
	if recDel.Code != http.StatusBadRequest || !strings.Contains(recDel.Body.String(), "read_only_engine") {
		t.Fatalf("expected 400 read_only_engine for external oMLX DELETE, got %d %s", recDel.Code, recDel.Body.String())
	}

	// Even if a disk preset exists for the external model ID, explicit SyncLocalPiProfile(stateDir, lib.Specs(), "")
	// MUST NOT apply presets to the external oMLX model.
	rawDoc := ModelPresetFile{
		Version: ModelPresetsSchemaVersion,
		Presets: map[string]ModelPreset{
			externalSpec.ModelID: {ContextLength: presetUint64Ptr(8192), MaxTokens: presetUint64Ptr(1234)},
			managedSpec.ModelID:  {ContextLength: presetUint64Ptr(8192), MaxTokens: presetUint64Ptr(1234)},
		},
	}
	store := lib.PresetStore()
	store.mu.Lock()
	if err := store.writeLocked(rawDoc); err != nil {
		store.mu.Unlock()
		t.Fatal(err)
	}
	store.mu.Unlock()

	if _, _, err := SyncLocalPiProfile(stateDir, lib.Specs(), ""); err != nil {
		t.Fatalf("SyncLocalPiProfile: %v", err)
	}
	modelsRaw, err := os.ReadFile(filepath.Join(ManagedPiDir(stateDir), "models.json"))
	if err != nil {
		t.Fatal(err)
	}
	var modelsDoc struct {
		Providers map[string]struct {
			Models []struct {
				ID            string `json:"id"`
				ContextWindow uint64 `json:"contextWindow"`
				MaxTokens     uint64 `json:"maxTokens"`
			} `json:"models"`
		} `json:"providers"`
	}
	if err := json.Unmarshal(modelsRaw, &modelsDoc); err != nil {
		t.Fatal(err)
	}
	extEntry := modelsDoc.Providers[externalSpec.Provider].Models[0]
	if extEntry.ContextWindow != 32768 || extEntry.MaxTokens == 1234 {
		t.Fatalf("external oMLX model in Pi was modified by preset: %+v", extEntry)
	}
	mgrEntry := modelsDoc.Providers[managedSpec.Provider].Models[0]
	if mgrEntry.ContextWindow != 8192 || mgrEntry.MaxTokens != 1234 {
		t.Fatalf("managed oMLX model in Pi did not receive its preset: %+v", mgrEntry)
	}
}

func TestR3P2_7_CancelledQueuedLegacyReloadSpawnsZeroChildProcesses(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	modelID := "qwen3-4b:Q4_K_M"
	fake.write("status.json", status(model(modelID, "loaded")))
	fake.script("unload", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(modelID)}},
		StatusAfter: statusJSON(model(modelID, "idle")),
	})
	fake.script("load", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(modelID)}},
		StatusAfter: statusJSON(model(modelID, "loaded")),
	})
	lib := New(Options{
		Tool:              &fake.tool,
		Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())
	if row := modelState(*lib.Snapshot(), modelID); row == nil || row.State != "loaded" {
		t.Fatalf("expected loaded fake tool row for %s, got %+v", modelID, row)
	}

	// Hold the model's load reservation so ReloadAndWaitLoaded queues behind it.
	lib.mu.Lock()
	heldRes, ok := lib.tryAcquireLoadReservationLocked(modelID, "manual")
	lib.mu.Unlock()
	if !ok || heldRes == nil {
		t.Fatal("failed to acquire test load reservation")
	}

	reloadCtx, cancelReload := context.WithCancel(context.Background())
	errCh := make(chan error, 1)
	go func() {
		errCh <- lib.ReloadAndWaitLoaded(reloadCtx, modelID, 15*time.Second)
	}()

	// Wait until ReloadAndWaitLoaded has established its generation token and queued.
	deadline := time.Now().Add(3 * time.Second)
	for {
		lib.mu.Lock()
		gen := lib.activePresetGen[modelID]
		lib.mu.Unlock()
		if gen > 0 {
			break
		}
		if time.Now().After(deadline) {
			lib.releaseLoadReservation(heldRes)
			t.Fatal("timed out waiting for queued reload to allocate preset generation")
		}
		time.Sleep(10 * time.Millisecond)
	}

	cancelReload()
	select {
	case err := <-errCh:
		if !errors.Is(err, context.Canceled) {
			lib.releaseLoadReservation(heldRes)
			t.Fatalf("expected context.Canceled from cancelled queued reload, got %v", err)
		}
	case <-time.After(3 * time.Second):
		lib.releaseLoadReservation(heldRes)
		t.Fatal("cancelled queued reload did not return promptly")
	}

	// Release the reservation and verify the cancelled goroutine NEVER spawns a load child.
	lib.releaseLoadReservation(heldRes)
	time.Sleep(150 * time.Millisecond)
	if loads := callsWithPrefix(fake, "load "); len(loads) != 0 {
		t.Fatalf("cancelled queued legacy reload still spawned load child: %v", loads)
	}
}

func TestR3P3_1_ActivePresetGenBoundedAcrossFailedRowsAndStopAll(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	lib := New(Options{
		StateDirectory:    stateDir,
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)

	// Commit a failed row for an untracked model ID: must not grow activePresetGen.
	lib.commit(wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{{
			ID:     "never-tracked-failed:4bit",
			Engine: "llama.cpp",
			State:  "failed",
		}},
	}, true, nil)

	// Allocate a stale token before clearing and resetting.
	staleID := "stale-token-model:4bit"
	staleGen := lib.BeginPresetReload(staleID)

	for i := 0; i < 2048; i++ {
		id := fmt.Sprintf("ephemeral-loaded-%04d:4bit", i)
		lib.FreezeLoadedPreset(id, &ModelPreset{MaxTokens: presetUint64Ptr(1024)})
		lib.ClearLoadedPreset(id)
	}

	lib.resetStateAfterStop(stateDir)

	lib.mu.Lock()
	activeCount := len(lib.activeLoadedPresets)
	genCount := len(lib.activePresetGen)
	lib.mu.Unlock()
	if activeCount != 0 {
		t.Fatalf("expected activeLoadedPresets=0 after StopAll reset, got %d", activeCount)
	}
	if genCount != 0 {
		t.Fatalf("expected activePresetGen=0 after StopAll reset (no unbounded history), got %d", genCount)
	}

	// Stale generation token issued before resetStateAfterStop MUST still be rejected.
	if lib.FreezeLoadedPresetIfGeneration(staleID, staleGen, &ModelPreset{MaxTokens: presetUint64Ptr(2222)}) {
		t.Fatal("stale generation token was erroneously accepted after resetStateAfterStop")
	}
	// New token for the same ID must be strictly higher than staleGen.
	freshGen := lib.BeginPresetReload(staleID)
	if freshGen <= staleGen {
		t.Fatalf("expected fresh generation > staleGen (%d), got %d", staleGen, freshGen)
	}
}

func TestR3P1_1_DeletedStateDirRecycledInodeNeverHijacksNewStore(t *testing.T) {
	t.Parallel()
	// Regression for Linux ext4/tmpfs inode recycling across TempDir cleanups:
	// a previously registered store whose directory was deleted must be evicted
	// instead of falsely matching a newly created unrelated directory via stale
	// cached os.FileInfo.
	base := t.TempDir()
	oldDir := filepath.Join(base, "ephemeral-old")
	oldStore := NewModelPresetStore(oldDir, nil)
	caps := ResolveModelPresetCapabilities("llama.cpp", true, 24<<30, 65536, "recycled-test:4bit")
	if _, _, err := oldStore.Set("recycled-test:4bit", ModelPreset{MaxTokens: presetUint64Ptr(1234)}, caps); err != nil {
		t.Fatalf("seed oldStore: %v", err)
	}
	if err := os.RemoveAll(oldDir); err != nil {
		t.Fatal(err)
	}

	newDir := filepath.Join(base, "ephemeral-new")
	if err := os.MkdirAll(filepath.Join(newDir, "local-models"), 0o700); err != nil {
		t.Fatal(err)
	}

	newStore := NewModelPresetStore(newDir, nil)
	if newStore == oldStore {
		t.Fatal("deleted store hijacked new directory via recycled inode")
	}
	modelPresetStoreRegistryMu.Lock()
	_, oldStillRegistered := modelPresetStoreRegistry[oldStore.Path()]
	modelPresetStoreRegistryMu.Unlock()
	if oldStillRegistered {
		t.Fatal("expected deleted store entry to be evicted from modelPresetStoreRegistry")
	}
	if newStore.Path() != canonicalModelPresetsPath(ModelPresetsFilePath(newDir)) {
		t.Fatalf("newStore bound to wrong path: got %q", newStore.Path())
	}
	if _, _, err := newStore.Set("recycled-test:4bit", ModelPreset{MaxTokens: presetUint64Ptr(2345)}, caps); err != nil {
		t.Fatalf("newStore.Set: %v", err)
	}
	got, ok, err := newStore.Get("recycled-test:4bit")
	if err != nil || !ok || got.MaxTokens == nil || *got.MaxTokens != 2345 {
		t.Fatalf("expected newStore to persist to newDir, got ok=%v err=%v preset=%+v", ok, err, got)
	}
}

func TestR4P1_1_PreRegisteredMissingCaseAliasesMergeAfterExternalDirCreation(t *testing.T) {
	t.Parallel()
	base := t.TempDir()
	probeA := filepath.Join(base, "CaseProbe")
	probeB := filepath.Join(base, "caseprobe")
	if err := os.Mkdir(probeA, 0o700); err != nil {
		t.Fatal(err)
	}
	infoA, errA := os.Stat(probeA)
	infoB, errB := os.Stat(probeB)
	if errA != nil || errB != nil || !os.SameFile(infoA, infoB) {
		t.Skip("filesystem is case-sensitive; case-alias merge only applies to case-insensitive volumes")
	}

	upperDir := filepath.Join(base, "State")
	lowerDir := filepath.Join(base, "state")

	// Pre-register BOTH missing paths before any directory exists.
	sUpper := NewModelPresetStore(upperDir, nil)
	sLower := NewModelPresetStore(lowerDir, nil)

	// External component creates the parent presets directory.
	if err := os.MkdirAll(filepath.Dir(sUpper.Path()), 0o700); err != nil {
		t.Fatal(err)
	}

	// Re-fetching via both original paths must converge to one canonical store.
	sUpperAfter := NewModelPresetStore(upperDir, nil)
	sLowerAfter := NewModelPresetStore(lowerDir, nil)
	if sUpperAfter != sLowerAfter {
		t.Fatalf("case-insensitive alias stores failed to merge after external dir creation: %p vs %p", sUpperAfter, sLowerAfter)
	}

	// Verify immediate tx lock is shared across both original handles too.
	releaseModel, err := sUpper.AcquireModelImmediateTx(context.Background(), "m-a")
	if err != nil {
		t.Fatalf("AcquireModelImmediateTx: %v", err)
	}
	shortCtx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	_, globalErr := sLower.AcquireGlobalImmediateTx(shortCtx)
	cancel()
	releaseModel()
	if !errors.Is(globalErr, context.DeadlineExceeded) {
		t.Fatalf("expected shared immediate tx lock across merged aliases, got %v", globalErr)
	}

	// Two independent HTTP handlers created from the two aliases must preserve
	// all 20/20 concurrent PUTs without lost updates.
	hUpper := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{StateDir: upperDir})
	hLower := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{StateDir: lowerDir})
	const total = 20
	var wg sync.WaitGroup
	errCh := make(chan error, total)
	for i := 0; i < total; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			id := fmt.Sprintf("r4-alias-model-%02d:4bit", idx)
			body := fmt.Sprintf(`{"model_id":%q,"engine":"llama.cpp","preset":{"max_tokens":%d}}`, id, 1000+idx)
			req := httptest.NewRequest(http.MethodPut, "/v1/local-models/presets", strings.NewReader(body))
			rec := httptest.NewRecorder()
			if idx%2 == 0 {
				hUpper.ServeHTTP(rec, req)
			} else {
				hLower.ServeHTTP(rec, req)
			}
			if rec.Code != http.StatusOK {
				errCh <- fmt.Errorf("idx=%d status=%d body=%s", idx, rec.Code, rec.Body.String())
			}
		}(i)
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
	doc, err := sUpperAfter.List()
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(doc.Presets) != total {
		t.Fatalf("lost writes across pre-registered case aliases: got %d/%d presets", len(doc.Presets), total)
	}
}

func TestR4P1_2_ActiveRollbackSurvivesUnrelatedKeySeqPruning1025ItemsAndSingleKey(t *testing.T) {
	t.Parallel()
	caps := ResolveModelPresetCapabilities("llama.cpp", true, 24<<30, 65536, "batch:4bit")

	// Part A: 1,025 items global clear + 1,025 unrelated Deletes causing pruning -> 100% restored.
	t.Run("global_clear_1025_items_with_unrelated_pruning", func(t *testing.T) {
		store := NewModelPresetStore(t.TempDir(), nil)
		const total = 1025
		doc := ModelPresetFile{
			Version: ModelPresetsSchemaVersion,
			Presets: make(map[string]ModelPreset, total),
		}
		for i := 0; i < total; i++ {
			id := fmt.Sprintf("m-%04d", i)
			doc.Presets[id] = ModelPreset{MaxTokens: presetUint64Ptr(uint64(1000 + i))}
		}
		store.mu.Lock()
		if err := store.writeLocked(doc); err != nil {
			store.mu.Unlock()
			t.Fatal(err)
		}
		store.mu.Unlock()

		cleared, rollback, finish, err := store.SnapshotAndClearWithTx("")
		if err != nil {
			t.Fatalf("SnapshotAndClearWithTx: %v", err)
		}
		defer finish()
		if len(cleared) != total {
			t.Fatalf("expected %d cleared IDs, got %d", total, len(cleared))
		}

		// Trigger heavy keySeq pruning with 1,025 completely unrelated Deletes.
		for i := 0; i < total; i++ {
			if _, delErr := store.Delete(fmt.Sprintf("unrelated-%04d", i)); delErr != nil {
				t.Fatalf("unrelated Delete %d: %v", i, delErr)
			}
		}
		store.mu.Lock()
		keySeqLen := len(store.keySeq)
		store.mu.Unlock()
		if keySeqLen > defaultMaxModelPresetKeySeqCount {
			t.Fatalf("expected keySeq bounded <= %d, got %d", defaultMaxModelPresetKeySeqCount, keySeqLen)
		}

		// Also insert one concurrent PUT on m-0000 and one concurrent DELETE on m-0001.
		if _, _, err := store.Set("m-0000", ModelPreset{MaxTokens: presetUint64Ptr(9999)}, caps); err != nil {
			t.Fatalf("concurrent Set m-0000: %v", err)
		}
		if _, err := store.Delete("m-0001"); err != nil {
			t.Fatalf("concurrent Delete m-0001: %v", err)
		}

		if _, err := rollback(); err != nil {
			t.Fatalf("rollback: %v", err)
		}
		after, err := store.List()
		if err != nil {
			t.Fatalf("List after rollback: %v", err)
		}
		// m-0000 keeps 9999, m-0001 stays deleted, all other 1,023 untouched items restored.
		if len(after.Presets) != total-1 {
			t.Fatalf("expected %d presets after rollback, got %d", total-1, len(after.Presets))
		}
		if got := after.Presets["m-0000"]; got.MaxTokens == nil || *got.MaxTokens != 9999 {
			t.Fatalf("m-0000 newer PUT clobbered: %+v", got)
		}
		if _, exists := after.Presets["m-0001"]; exists {
			t.Fatal("m-0001 newer DELETE resurrected")
		}
		for i := 2; i < total; i++ {
			id := fmt.Sprintf("m-%04d", i)
			got, ok := after.Presets[id]
			if !ok || got.MaxTokens == nil || *got.MaxTokens != uint64(1000+i) {
				t.Fatalf("untouched item %s lost after pruning: ok=%v got=%+v", id, ok, got)
			}
		}
	})

	// Part B & C: Single-key SetWithRollback (1111->2222) and DeleteWithRollback (1111->absent)
	// survive 1,025 unrelated Deletes that prune keySeq.
	t.Run("single_key_set_and_delete_rollback_survive_pruning", func(t *testing.T) {
		store := NewModelPresetStore(t.TempDir(), nil)
		const target = "target-single:4bit"
		if _, _, err := store.Set(target, ModelPreset{MaxTokens: presetUint64Ptr(1111)}, caps); err != nil {
			t.Fatal(err)
		}
		_, _, rbSet, err := store.SetWithRollback(target, ModelPreset{MaxTokens: presetUint64Ptr(2222)}, caps)
		if err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 1025; i++ {
			if _, err := store.Delete(fmt.Sprintf("unrelated-set-%04d", i)); err != nil {
				t.Fatal(err)
			}
		}
		if err := rbSet(); err != nil {
			t.Fatalf("rbSet: %v", err)
		}
		got, ok, err := store.Get(target)
		if err != nil || !ok || got.MaxTokens == nil || *got.MaxTokens != 1111 {
			t.Fatalf("SetWithRollback failed to restore 1111 after pruning: ok=%v err=%v got=%+v", ok, err, got)
		}

		_, rbDel, err := store.DeleteWithRollback(target)
		if err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 1025; i++ {
			if _, err := store.Delete(fmt.Sprintf("unrelated-del-%04d", i)); err != nil {
				t.Fatal(err)
			}
		}
		if err := rbDel(); err != nil {
			t.Fatalf("rbDel: %v", err)
		}
		got, ok, err = store.Get(target)
		if err != nil || !ok || got.MaxTokens == nil || *got.MaxTokens != 1111 {
			t.Fatalf("DeleteWithRollback failed to restore 1111 after pruning: ok=%v err=%v got=%+v", ok, err, got)
		}
	})

	// Part D: Evicted unclosed legacy rollback returns explicit error rather than nil.
	t.Run("evicted_unclosed_rollback_returns_explicit_error", func(t *testing.T) {
		store := NewModelPresetStore(t.TempDir(), nil)
		_, _, firstRB, err := store.SetWithRollback("evict-0", ModelPreset{MaxTokens: presetUint64Ptr(1111)}, caps)
		if err != nil {
			t.Fatal(err)
		}
		for i := 1; i <= maxActivePresetRollbackTxs+5; i++ {
			_, _, _, setErr := store.SetWithRollback(fmt.Sprintf("evict-%d", i), ModelPreset{MaxTokens: presetUint64Ptr(1200)}, caps)
			if setErr != nil {
				t.Fatal(setErr)
			}
		}
		if rbErr := firstRB(); !errors.Is(rbErr, ErrModelPresetRollbackExpired) {
			t.Fatalf("expected ErrModelPresetRollbackExpired for evicted rollback, got %v", rbErr)
		}
	})
}

func TestR4P1_3_SharedOMLXGuardSerializedAcrossModelsAndEqualGuardMetadataRestored(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	loadAEntered := make(chan struct{}, 4)
	releaseLoadA := make(chan struct{})
	var failLoadA atomic.Bool
	failLoadA.Store(true)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"model-a-8b"},{"id":"model-b-8b"}]}`))
		case r.URL.Path == "/admin/api/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{
					{"id": "model-a-8b", "loaded": true, "context_length": 32768},
					{"id": "model-b-8b", "loaded": true, "context_length": 32768},
				},
			})
		case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
			if strings.Contains(r.URL.Path, "model-a-8b") {
				select {
				case loadAEntered <- struct{}{}:
				default:
				}
				<-releaseLoadA
				if failLoadA.Load() {
					w.WriteHeader(http.StatusInternalServerError)
					_, _ = w.Write([]byte(`{"error":"model-a load failed"}`))
					return
				}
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
		t.Fatal(err)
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

	snap := lib.Snapshot()
	if snap == nil || len(snap.Models) != 2 {
		t.Fatalf("expected 2 models, got %+v", snap)
	}
	var modelA, modelB string
	for _, m := range snap.Models {
		if strings.Contains(m.ID, "model-a") {
			modelA = m.ID
		} else {
			modelB = m.ID
		}
	}

	restartOpts := OMLXRestartTuningOptions{
		ActiveRequests: func(context.Context) (int, error) { return 0, nil },
		StopFn:         func(context.Context) error { return nil },
		StartFn:        func(context.Context, OMLXConfig, map[string]string) error { return nil },
		HealthFn:       func(context.Context) bool { return true },
	}
	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir:           stateDir,
		Library:            lib,
		OMLXRestartOptions: restartOpts,
	})

	// Part A: Start A immediate PUT 18 GB (blocked in /load), then start B immediate PUT 9 GB.
	// Single-writer immediate tx serializes B behind A so A's failure rolls back to 15 GB
	// BEFORE B runs and applies 9 GB cleanly.
	recACh := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelA+`","apply_now":true,"preset":{"memory_guard_gb":18}}`),
		))
		recACh <- rec
	}()
	select {
	case <-loadAEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for model A to reach /load")
	}

	recBCh := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelB+`","apply_now":true,"preset":{"memory_guard_gb":9}}`),
		))
		recBCh <- rec
	}()

	// Verify B does NOT bypass A while A holds the immediate tx lock.
	select {
	case recB := <-recBCh:
		t.Fatalf("model B immediate PUT bypassed in-flight model A tx: status=%d body=%s", recB.Code, recB.Body.String())
	case <-time.After(80 * time.Millisecond):
	}

	close(releaseLoadA)
	recA := <-recACh
	if recA.Code != http.StatusInternalServerError {
		t.Fatalf("expected model A PUT 500, got %d %s", recA.Code, recA.Body.String())
	}
	recB := <-recBCh
	if recB.Code != http.StatusOK {
		t.Fatalf("expected model B PUT 200 after model A rolled back, got %d %s", recB.Code, recB.Body.String())
	}
	if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 9 {
		t.Fatalf("shared oMLX MemoryGuardGB clobbered by failed model A: got %d, want 9", got)
	}
	if _, existsA, err := lib.PresetStore().Get(modelA); err != nil || existsA {
		t.Fatalf("expected failed model A disk preset absent, exists=%v err=%v", existsA, err)
	}
	if gotB, existsB, err := lib.PresetStore().Get(modelB); err != nil || !existsB || gotB.MemoryGuardGB == nil || *gotB.MemoryGuardGB != 9 {
		t.Fatalf("expected model B preset 9 GB, exists=%v err=%v got=%+v", existsB, err, gotB)
	}

	// Part B (TestMoreEqualGuard): Putting an equal guard (currently 9 GB with override=9 ->
	// first clear B back to baseline 15 GB / nil override, then fail immediate PUT with 15 GB)
	// MUST restore activeModelGuardOverride to nil even though no restart occurred.
	recDelB := httptest.NewRecorder()
	handler.ServeHTTP(recDelB, httptest.NewRequest(
		http.MethodDelete,
		"/v1/local-models/presets?model_id="+modelB+"&apply_now=true",
		nil,
	))
	if recDelB.Code != http.StatusOK {
		t.Fatalf("DELETE model B failed: %d %s", recDelB.Code, recDelB.Body.String())
	}
	if ov := backend.SnapshotModelGuardOverride(); ov != nil {
		t.Fatalf("expected nil override after clearing B, got %+v", ov)
	}

	recEqual := httptest.NewRecorder()
	handler.ServeHTTP(recEqual, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(`{"model_id":"`+modelA+`","apply_now":true,"preset":{"memory_guard_gb":15}}`),
	))
	if recEqual.Code != http.StatusInternalServerError {
		t.Fatalf("expected equal-guard PUT 500, got %d %s", recEqual.Code, recEqual.Body.String())
	}
	if ov := backend.SnapshotModelGuardOverride(); ov != nil {
		t.Fatalf("expected nil activeModelGuardOverride after failed equal-guard PUT, got %+v", ov)
	}
}

func TestR4P1_6_HealthCheckFailedLegacyReloadNotSelfCancelledAfterPreUnload(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	modelID := "qwen3-4b:Q4_K_M"
	fake.write("status.json", status(failedRow(modelID, "HEALTH_CHECK_FAILED", "engine exited unexpectedly")))
	fake.script("unload", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(modelID)}},
		StatusAfter: statusJSON(model(modelID, "idle")),
	})
	fake.script("load", fakeScript{
		Lines:       []fakeLine{{Line: resultLine(modelID)}},
		StatusAfter: statusJSON(model(modelID, "loaded")),
	})
	lib := New(Options{
		Tool:              &fake.tool,
		Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := lib.ReloadAndWaitLoaded(ctx, modelID, 8*time.Second); err != nil {
		t.Fatalf("HEALTH_CHECK_FAILED reload failed (caller ctx.Err=%v): %v", ctx.Err(), err)
	}
	if unloads := callsWithPrefix(fake, "unload "); len(unloads) != 1 {
		t.Fatalf("expected 1 pre-cleanup unload, got %d (%v)", len(unloads), unloads)
	}
	if loads := callsWithPrefix(fake, "load "); len(loads) != 1 {
		t.Fatalf("expected 1 load after pre-cleanup unload, got %d (%v)", len(loads), loads)
	}
	if row := modelState(*lib.Snapshot(), modelID); row == nil || row.State != "loaded" {
		t.Fatalf("expected final loaded state for %s, got %+v", modelID, row)
	}
}

func TestR4P1_7_FirstImmediatePutFailurePreservesExplicitNilFreezeAgainstConcurrentDeferredPut(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	loadEntered := make(chan struct{}, 2)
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
			select {
			case loadEntered <- struct{}{}:
			default:
			}
			<-releaseLoad
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"error":"first immediate put load failed"}`))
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
		t.Fatal(err)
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

	modelID := lib.Snapshot().Models[0].ID
	readPiMaxTokens := func() uint64 {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join(ManagedPiDir(stateDir), "models.json"))
		if err != nil {
			t.Fatal(err)
		}
		var doc struct {
			Providers map[string]struct {
				Models []struct {
					MaxTokens uint64 `json:"maxTokens"`
				} `json:"models"`
			} `json:"providers"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatal(err)
		}
		for _, p := range doc.Providers {
			if len(p.Models) > 0 {
				return p.Models[0].MaxTokens
			}
		}
		t.Fatal("missing Pi model entry")
		return 0
	}
	initMax := readPiMaxTokens()

	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
	})

	// 1. Start first immediate PUT 2222 and block inside /load.
	rec1Ch := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelID+`","apply_now":true,"preset":{"max_tokens":2222}}`),
		))
		rec1Ch <- rec
	}()
	select {
	case <-loadEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for immediate PUT to reach /load")
	}

	// 2. While blocked, deferred PUT 3333 succeeds.
	rec2 := httptest.NewRecorder()
	handler.ServeHTTP(rec2, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(`{"model_id":"`+modelID+`","apply_now":false,"preset":{"max_tokens":3333}}`),
	))
	if rec2.Code != http.StatusOK {
		close(releaseLoad)
		t.Fatalf("deferred PUT 3333 failed: %d %s", rec2.Code, rec2.Body.String())
	}

	// 3. Let first immediate PUT fail.
	close(releaseLoad)
	rec1 := <-rec1Ch
	if rec1.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 for failed first immediate PUT, got %d %s", rec1.Code, rec1.Body.String())
	}

	// Disk MUST retain 3333 for next load.
	saved, ok, err := lib.PresetStore().Get(modelID)
	if err != nil || !ok || saved.MaxTokens == nil || *saved.MaxTokens != 3333 {
		t.Fatalf("expected disk preset 3333 preserved, ok=%v err=%v saved=%+v", ok, err, saved)
	}
	// Active runtime MUST remain clean defaults (NOT 3333).
	if rt, hasRT := lib.PresetForRuntimeModel(modelID); hasRT {
		t.Fatalf("deferred preset 3333 leaked into active runtime after failed first immediate PUT: %+v", rt)
	}
	if got := readPiMaxTokens(); got != initMax {
		t.Fatalf("Pi models.json leaked after rollback: got %d, want %d", got, initMax)
	}
	// Ordinary Refresh MUST NOT leak 3333 into Pi or active runtime either.
	lib.Refresh(context.Background())
	if rt, hasRT := lib.PresetForRuntimeModel(modelID); hasRT {
		t.Fatalf("deferred preset 3333 leaked into runtime after Refresh: %+v", rt)
	}
	if got := readPiMaxTokens(); got != initMax {
		t.Fatalf("Pi models.json leaked 3333 after ordinary Refresh: got %d, want %d", got, initMax)
	}
}

func TestR4P2_1_QueuedImmediatePutAppliesImmutableCandidateDespiteLaterDeferredWrite(t *testing.T) {
	t.Parallel()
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
		t.Fatal(err)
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

	modelID := lib.Snapshot().Models[0].ID
	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
	})

	// Hold the model load reservation externally so the immediate PUT queues behind it.
	lib.mu.Lock()
	heldRes, ok := lib.tryAcquireLoadReservationLocked(modelID, "manual")
	lib.mu.Unlock()
	if !ok || heldRes == nil {
		t.Fatal("failed to acquire initial load reservation")
	}

	rec1Ch := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelID+`","apply_now":true,"preset":{"max_tokens":2222}}`),
		))
		rec1Ch <- rec
	}()

	// Wait until immediate PUT 2222 has allocated its generation and queued.
	deadline := time.Now().Add(3 * time.Second)
	for {
		lib.mu.Lock()
		gen := lib.activePresetGen[modelID]
		lib.mu.Unlock()
		if gen > 0 {
			break
		}
		if time.Now().After(deadline) {
			lib.releaseLoadReservation(heldRes)
			t.Fatal("timed out waiting for immediate PUT 2222 to queue")
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Deferred PUT 3333 runs while 2222 is queued.
	rec2 := httptest.NewRecorder()
	handler.ServeHTTP(rec2, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(`{"model_id":"`+modelID+`","apply_now":false,"preset":{"max_tokens":3333}}`),
	))
	if rec2.Code != http.StatusOK {
		lib.releaseLoadReservation(heldRes)
		t.Fatalf("deferred PUT 3333 failed: %d %s", rec2.Code, rec2.Body.String())
	}

	// Release reservation so immediate PUT 2222 executes its load.
	lib.releaseLoadReservation(heldRes)
	rec1 := <-rec1Ch
	if rec1.Code != http.StatusOK {
		t.Fatalf("immediate PUT 2222 failed: %d %s", rec1.Code, rec1.Body.String())
	}
	var env1 struct {
		OK   bool                    `json:"ok"`
		Data ModelPresetSaveResponse `json:"data"`
	}
	if err := json.Unmarshal(rec1.Body.Bytes(), &env1); err != nil || !env1.OK {
		t.Fatalf("decode rec1: %v", err)
	}
	if env1.Data.AppliedMode != "reloaded" || env1.Data.Effective.MaxTokens == nil || *env1.Data.Effective.MaxTokens != 2222 {
		t.Fatalf("unexpected immediate PUT 2222 response: %+v", env1.Data)
	}

	// Active runtime AND Pi models.json MUST reflect 2222 (the candidate applied by rec1),
	// while disk retains 3333 for the NEXT load!
	rt, hasRT := lib.PresetForRuntimeModel(modelID)
	if !hasRT || rt.MaxTokens == nil || *rt.MaxTokens != 2222 {
		t.Fatalf("active runtime mismatched immediate PUT response: hasRT=%v rt=%+v (want 2222)", hasRT, rt)
	}
	rawPi, err := os.ReadFile(filepath.Join(ManagedPiDir(stateDir), "models.json"))
	if err != nil {
		t.Fatal(err)
	}
	var piDoc struct {
		Providers map[string]struct {
			Models []struct {
				MaxTokens uint64 `json:"maxTokens"`
			} `json:"models"`
		} `json:"providers"`
	}
	if err := json.Unmarshal(rawPi, &piDoc); err != nil {
		t.Fatal(err)
	}
	for _, p := range piDoc.Providers {
		for _, m := range p.Models {
			if m.MaxTokens != 2222 {
				t.Fatalf("Pi models.json mismatched immediate PUT response: got %d, want 2222", m.MaxTokens)
			}
		}
	}
	saved, ok, err := lib.PresetStore().Get(modelID)
	if err != nil || !ok || saved.MaxTokens == nil || *saved.MaxTokens != 3333 {
		t.Fatalf("expected disk to retain deferred 3333 for next load, ok=%v err=%v saved=%+v", ok, err, saved)
	}
}

func TestR4P2_4_DuplicateModelIDAcrossBackendsFailsClosedRegardlessOfOrder(t *testing.T) {
	t.Parallel()
	runCase := func(t *testing.T, managedFirst bool) {
		stateDir := t.TempDir()
		newMockServer := func() *httptest.Server {
			return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/v1/models":
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"data":[{"id":"same-model"}]}`))
				case "/admin/api/models":
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]any{
						"models": []map[string]any{{
							"id":             "same-model",
							"loaded":         true,
							"context_length": 32768,
						}},
					})
				default:
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write([]byte(`{}`))
				}
			}))
		}
		srvManaged := newMockServer()
		defer srvManaged.Close()
		srvExternal := newMockServer()
		defer srvExternal.Close()

		managedBackend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            "/usr/local/bin/omlx",
			BaseURL:               srvManaged.URL,
			TotalMemoryBytes:      24 << 30,
			MemoryGuardGB:         15,
			HotCacheMaxSize:       "1GB",
			PagedSSDCacheMaxSize:  "32GB",
			MaxConcurrentRequests: 2,
		})
		if err != nil {
			t.Fatal(err)
		}
		externalBackend, err := NewOMLXBackend(OMLXConfig{
			BaseURL:          srvExternal.URL,
			TotalMemoryBytes: 24 << 30,
		})
		if err != nil {
			t.Fatal(err)
		}
		backends := []LocalModelBackend{managedBackend, externalBackend}
		if !managedFirst {
			backends = []LocalModelBackend{externalBackend, managedBackend}
		}

		lib := New(Options{
			StateDirectory:    stateDir,
			Backends:          backends,
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
		t.Cleanup(lib.Close)
		lib.Refresh(context.Background())

		snap := lib.Snapshot()
		if snap == nil || len(snap.Models) != 1 {
			t.Fatalf("expected 1 merged row for same-model, got %+v", snap)
		}
		modelID := snap.Models[0].ID
		if !lib.IsAmbiguousModelID(modelID) {
			t.Fatalf("expected IsAmbiguousModelID(%q)=true (managedFirst=%v)", modelID, managedFirst)
		}

		handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
			StateDir: stateDir,
			Library:  lib,
		})
		recPut := httptest.NewRecorder()
		handler.ServeHTTP(recPut, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelID+`","preset":{"context_length":8192,"max_tokens":1234}}`),
		))
		if recPut.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for ambiguous PUT (managedFirst=%v), got %d %s", managedFirst, recPut.Code, recPut.Body.String())
		}
		recDel := httptest.NewRecorder()
		handler.ServeHTTP(recDel, httptest.NewRequest(
			http.MethodDelete,
			"/v1/local-models/presets?model_id="+modelID,
			nil,
		))
		if recDel.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for ambiguous DELETE (managedFirst=%v), got %d %s", managedFirst, recDel.Code, recDel.Body.String())
		}
		recGet := httptest.NewRecorder()
		handler.ServeHTTP(recGet, httptest.NewRequest(http.MethodGet, "/v1/local-models/presets?model_id="+modelID, nil))
		if recGet.Code != http.StatusOK {
			t.Fatalf("GET ambiguous model failed: %d %s", recGet.Code, recGet.Body.String())
		}
		var env struct {
			OK   bool            `json:"ok"`
			Data ModelPresetView `json:"data"`
		}
		if err := json.Unmarshal(recGet.Body.Bytes(), &env); err != nil || !env.OK {
			t.Fatalf("decode GET: %v", err)
		}
		if env.Data.Capabilities.Managed || !env.Data.Capabilities.ReadOnly {
			t.Fatalf("ambiguous model must be read-only regardless of order (managedFirst=%v): %+v", managedFirst, env.Data.Capabilities)
		}

		// Even if a disk preset exists, SyncLocalPiProfile MUST NOT apply it to an ambiguous ID.
		store := lib.PresetStore()
		store.mu.Lock()
		if err := store.writeLocked(ModelPresetFile{
			Version: ModelPresetsSchemaVersion,
			Presets: map[string]ModelPreset{
				modelID: {ContextLength: presetUint64Ptr(8192), MaxTokens: presetUint64Ptr(1234)},
			},
		}); err != nil {
			store.mu.Unlock()
			t.Fatal(err)
		}
		store.mu.Unlock()
		if _, _, err := SyncLocalPiProfile(stateDir, lib.Specs(), ""); err != nil {
			t.Fatalf("SyncLocalPiProfile: %v", err)
		}
		rawPi, err := os.ReadFile(filepath.Join(ManagedPiDir(stateDir), "models.json"))
		if err != nil {
			t.Fatal(err)
		}
		var piDoc struct {
			Providers map[string]struct {
				Models []struct {
					ContextWindow uint64 `json:"contextWindow"`
					MaxTokens     uint64 `json:"maxTokens"`
				} `json:"models"`
			} `json:"providers"`
		}
		if err := json.Unmarshal(rawPi, &piDoc); err != nil {
			t.Fatal(err)
		}
		for _, p := range piDoc.Providers {
			for _, m := range p.Models {
				if m.ContextWindow == 8192 || m.MaxTokens == 1234 {
					t.Fatalf("ambiguous model Pi entry modified by preset (managedFirst=%v): %+v", managedFirst, m)
				}
			}
		}
	}

	t.Run("managed_first", func(t *testing.T) { runCase(t, true) })
	t.Run("external_first", func(t *testing.T) { runCase(t, false) })
}

func TestR4P2_5_TopLevelNullOrNonObjectPresetsFileFailsClosedBeforeLoad(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name    string
		payload string
	}{
		{name: "null_literal", payload: "null\n"},
		{name: "array_root", payload: "[]\n"},
		{name: "scalar_root", payload: `"invalid"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeTool(t)
			modelID := "qwen3-4b:Q4_K_M"
			fake.write("status.json", status(model(modelID, "loaded")))
			fake.script("unload", fakeScript{
				Lines:       []fakeLine{{Line: resultLine(modelID)}},
				StatusAfter: statusJSON(model(modelID, "idle")),
			})
			fake.script("load", fakeScript{
				Lines:       []fakeLine{{Line: resultLine(modelID)}},
				StatusAfter: statusJSON(model(modelID, "loaded")),
			})
			lib := New(Options{
				Tool:              &fake.tool,
				Environment:       map[string]string{"LOCALMODELS_FAKE_TOOL": "1", "GORACE": "atexit_sleep_ms=0", "PATH": os.Getenv("PATH")},
				JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
				ProgressInterval:  20 * time.Millisecond,
				IdleSweepInterval: time.Hour,
			})
			t.Cleanup(lib.Close)
			lib.Refresh(context.Background())

			presetPath := ModelPresetsFilePath(fake.tool.StateDirectory)
			if err := os.MkdirAll(filepath.Dir(presetPath), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(presetPath, []byte(tc.payload), 0o600); err != nil {
				t.Fatal(err)
			}

			if err := lib.ReloadAndWaitLoaded(context.Background(), modelID, 5*time.Second); err == nil {
				t.Fatalf("ReloadAndWaitLoaded must reject %s presets file", tc.name)
			}
			refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: modelID}, time.Now().Add(5*time.Second))
			if !answered || refusal == nil {
				t.Fatalf("Act(ActionLoad) must refuse %s presets file, got refusal=%+v answered=%v", tc.name, refusal, answered)
			}
			if loads := callsWithPrefix(fake, "load "); len(loads) != 0 {
				t.Fatalf("spawned %d load children despite %s presets file", len(loads), tc.name)
			}
			if unloads := callsWithPrefix(fake, "unload "); len(unloads) != 0 {
				t.Fatalf("spawned %d unload children despite %s presets file", len(unloads), tc.name)
			}
		})
	}

	// Historical valid empty JSON object `{}` remains accepted.
	t.Run("valid_empty_object_accepted", func(t *testing.T) {
		stateDir := t.TempDir()
		presetPath := ModelPresetsFilePath(stateDir)
		if err := os.MkdirAll(filepath.Dir(presetPath), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(presetPath, []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		doc, err := NewModelPresetStore(stateDir, nil).List()
		if err != nil {
			t.Fatalf("expected valid empty object accepted, got %v", err)
		}
		if len(doc.Presets) != 0 {
			t.Fatalf("expected 0 presets, got %d", len(doc.Presets))
		}
	})

	// Pi tracker top-level `null` must also fail closed.
	t.Run("pi_tracker_null_rejected", func(t *testing.T) {
		piDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(piDir, presetAppliedMaxTokensFileName), []byte("null\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, _, _, err := readPresetAppliedMaxTokens(piDir); err == nil {
			t.Fatal("expected top-level null Pi tracker file to fail closed")
		}
	})
}

func TestR4P2_6_OMLXRollbackStopErrorIsPreservedAndNotClaimedRestored(t *testing.T) {
	t.Parallel()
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
		t.Fatal(err)
	}

	var stopCalls, startCalls atomic.Int32
	newGuard := 18
	tuningErr := backend.ApplyRuntimeRestartTuning(
		context.Background(),
		nil,
		OMLXRestartTuningPatch{MemoryGuardGB: &newGuard},
		OMLXRestartTuningOptions{
			ActiveRequests: func(context.Context) (int, error) { return 0, nil },
			StopFn: func(context.Context) error {
				if stopCalls.Add(1) == 2 {
					return errors.New("rb-stop-refused")
				}
				return nil
			},
			StartFn: func(context.Context, OMLXConfig, map[string]string) error {
				if startCalls.Add(1) == 1 {
					return errors.New("apply-start-refused")
				}
				return nil
			},
			HealthFn: func(context.Context) bool { return true },
		},
	)
	if tuningErr == nil {
		t.Fatal("expected error from failed ApplyRuntimeRestartTuning")
	}
	msg := tuningErr.Error()
	if !strings.Contains(msg, "apply-start-refused") {
		t.Fatalf("missing primary start error in %q", msg)
	}
	if !strings.Contains(msg, "rb-stop-refused") {
		t.Fatalf("rollback stop error was silently dropped: %q", msg)
	}
	if strings.Contains(msg, "restored previous config") {
		t.Fatalf("must not claim restored previous config when rollback stop failed: %q", msg)
	}
	if stopCalls.Load() != 2 || startCalls.Load() != 2 {
		t.Fatalf("expected 2 stop and 2 start calls, got stop=%d start=%d", stopCalls.Load(), startCalls.Load())
	}
}

type failingIdleLoadBackend struct {
	ids   []string
	loads atomic.Int32
}

func (b *failingIdleLoadBackend) Name() string                                  { return "omlx" }
func (b *failingIdleLoadBackend) Healthy(context.Context) bool                  { return true }
func (b *failingIdleLoadBackend) SupportsNativeJSONSchema(wire.LocalModel) bool { return true }
func (b *failingIdleLoadBackend) Close(context.Context) error                   { return nil }

func (b *failingIdleLoadBackend) Snapshot(_ context.Context, now time.Time) (wire.LocalModelsSnapshot, []DirectPiModelSpec, error) {
	models := make([]wire.LocalModel, 0, len(b.ids))
	for _, id := range b.ids {
		models = append(models, wire.LocalModel{
			ID:     id,
			Engine: EngineOMLX,
			State:  "idle",
		})
	}
	return wire.LocalModelsSnapshot{
		Available:  true,
		ObservedAt: now.UTC().Format(time.RFC3339Nano),
		Models:     models,
	}, nil, nil
}

func (b *failingIdleLoadBackend) HandlesModel(row wire.LocalModel) bool {
	return slices.Contains(b.ids, row.ID)
}

func (b *failingIdleLoadBackend) LoadModel(_ context.Context, _ string) error {
	b.loads.Add(1)
	return errors.New("simulated idle load failure")
}

func TestR4P3_1_FailedIdleBackendLoadsReleaseActivePresetGen(t *testing.T) {
	t.Parallel()
	const total = 128
	ids := make([]string, total)
	for i := 0; i < total; i++ {
		ids[i] = fmt.Sprintf("idle-fail-%03d:4bit", i)
	}
	backend := &failingIdleLoadBackend{ids: ids}
	lib := New(Options{
		StateDirectory:    t.TempDir(),
		Backends:          []LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	for _, id := range ids {
		refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: id}, time.Now().Add(5*time.Second))
		if !answered || refusal == nil {
			t.Fatalf("expected failed Act(ActionLoad) for %s, got refusal=%+v answered=%v", id, refusal, answered)
		}
	}

	// Wait until all load reservations settle.
	deadline := time.Now().Add(3 * time.Second)
	for {
		lib.mu.Lock()
		resCount := len(lib.loadReservations)
		lib.mu.Unlock()
		if resCount == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for loadReservations to drain: %d remaining", resCount)
		}
		time.Sleep(10 * time.Millisecond)
	}
	lib.Refresh(context.Background())

	lib.mu.Lock()
	resCount := len(lib.loadReservations)
	frozenCount := len(lib.activeLoadedPresets)
	genCount := len(lib.activePresetGen)
	lib.mu.Unlock()
	if backend.loads.Load() != total {
		t.Fatalf("expected %d load calls, got %d", total, backend.loads.Load())
	}
	if resCount != 0 || frozenCount != 0 || genCount != 0 {
		t.Fatalf("failed idle loads leaked preset generation state: reservations=%d frozen=%d activePresetGen=%d", resCount, frozenCount, genCount)
	}
}

func TestR5P1_1_StandaloneGlobalResetFailurePreservesUntouchedModelADeferredFreeze(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	var loadsA atomic.Int32
	var failModelB atomic.Bool
	loadBEntered := make(chan struct{}, 2)
	releaseLoadB := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"model-a-8b"},{"id":"model-b-8b"}]}`))
		case r.URL.Path == "/admin/api/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{
					{"id": "model-a-8b", "loaded": true, "context_length": 32768},
					{"id": "model-b-8b", "loaded": true, "context_length": 32768},
				},
			})
		case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
			if strings.Contains(r.URL.Path, "model-a-8b") {
				loadsA.Add(1)
			} else if failModelB.Load() && strings.Contains(r.URL.Path, "model-b-8b") {
				select {
				case loadBEntered <- struct{}{}:
				default:
				}
				<-releaseLoadB
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"error":"model-b reload failed"}`))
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
		t.Fatal(err)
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

	var modelA, modelB string
	for _, m := range lib.Snapshot().Models {
		if strings.Contains(m.ID, "model-a") {
			modelA = m.ID
		} else {
			modelB = m.ID
		}
	}

	readPiMaxByModel := func() map[string]uint64 {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join(ManagedPiDir(stateDir), "models.json"))
		if err != nil {
			t.Fatal(err)
		}
		var doc struct {
			Providers map[string]struct {
				Models []struct {
					ID        string `json:"id"`
					MaxTokens uint64 `json:"maxTokens"`
				} `json:"models"`
			} `json:"providers"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatal(err)
		}
		out := make(map[string]uint64)
		for _, p := range doc.Providers {
			for _, m := range p.Models {
				out[m.ID] = m.MaxTokens
			}
		}
		return out
	}

	initPiA := readPiMaxByModel()["model-a-8b"]
	// Standalone HTTP handler (no Daemon OnResetDefaults wired).
	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
	})

	// Seed ONLY model B with 8192/1234; leave model A with no preset or freeze.
	recSeedB := httptest.NewRecorder()
	handler.ServeHTTP(recSeedB, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(`{"model_id":"`+modelB+`","apply_now":true,"preset":{"context_length":8192,"max_tokens":1234}}`),
	))
	if recSeedB.Code != http.StatusOK {
		t.Fatalf("seed PUT B failed: %d %s", recSeedB.Code, recSeedB.Body.String())
	}
	loadsA.Store(0)
	failModelB.Store(true)

	recDelCh := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/v1/local-models/presets?apply_now=true", nil))
		recDelCh <- rec
	}()
	select {
	case <-loadBEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for global reset to pause at model B /load")
	}

	// While B is paused, deferred PUT 3333 on untouched model A succeeds and freezes A at nil.
	recDefA := httptest.NewRecorder()
	handler.ServeHTTP(recDefA, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(`{"model_id":"`+modelA+`","apply_now":false,"preset":{"max_tokens":3333}}`),
	))
	if recDefA.Code != http.StatusOK {
		close(releaseLoadB)
		t.Fatalf("deferred PUT A failed: %d %s", recDefA.Code, recDefA.Body.String())
	}

	// Fail B -> standalone global DELETE returns 500.
	close(releaseLoadB)
	recDel := <-recDelCh
	if recDel.Code != http.StatusInternalServerError {
		t.Fatalf("expected HTTP 500 on failed global DELETE, got %d %s", recDel.Code, recDel.Body.String())
	}
	if loadsA.Load() != 0 {
		t.Fatalf("expected 0 loads on untouched model A, got %d", loadsA.Load())
	}
	if rtA, okA := lib.PresetForRuntimeModel(modelA); okA {
		t.Fatalf("standalone global reset rollback wiped A's nil freeze and leaked 3333: %+v", rtA)
	}
	if frozenA, trackedA := lib.SnapshotLoadedPresetEntry(modelA); !trackedA || frozenA != nil {
		t.Fatalf("expected explicit nil freeze preserved for A, got tracked=%v preset=%+v", trackedA, frozenA)
	}
	piAfter := readPiMaxByModel()
	if piAfter["model-a-8b"] != initPiA || piAfter["model-b-8b"] != 1234 {
		t.Fatalf("unexpected Pi maxTokens after rollback: A=%d (want %d) B=%d (want 1234)", piAfter["model-a-8b"], initPiA, piAfter["model-b-8b"])
	}
	if savedA, ok, err := lib.PresetStore().Get(modelA); err != nil || !ok || savedA.MaxTokens == nil || *savedA.MaxTokens != 3333 {
		t.Fatalf("expected A disk preset 3333 preserved, ok=%v err=%v saved=%+v", ok, err, savedA)
	}
	if savedB, ok, err := lib.PresetStore().Get(modelB); err != nil || !ok || savedB.MaxTokens == nil || *savedB.MaxTokens != 1234 {
		t.Fatalf("expected B disk preset 1234 restored, ok=%v err=%v saved=%+v", ok, err, savedB)
	}
	// Ordinary Refresh must keep A at initPiA (never leaking 3333).
	lib.Refresh(context.Background())
	if rtA, okA := lib.PresetForRuntimeModel(modelA); okA {
		t.Fatalf("ordinary Refresh leaked A's deferred 3333 into runtime: %+v", rtA)
	}
	if got := readPiMaxByModel()["model-a-8b"]; got != initPiA {
		t.Fatalf("ordinary Refresh leaked A's deferred 3333 into Pi: got %d want %d", got, initPiA)
	}
}

func TestR5P1_2_NormalActionLoad9GBLimitNotRolledBackByQueuedOrFailedImmediatePut(t *testing.T) {
	t.Parallel()
	// Subtest 1 (TestR5ProofIdleGuard): Real placeholder oMLX subprocess verifies
	// --memory-guard-gb CLI args stay 9 GB when queued immediate PUT (18 GB) on A
	// is cancelled after idle B loads via ordinary Library.Act(ActionLoad) at 9 GB.
	t.Run("real_subprocess_cancelled_queued_put", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("POSIX shell placeholder binary test")
		}
		stateDir := t.TempDir()
		argsLog := filepath.Join(t.TempDir(), "omlx-args.log")
		fakeBin := filepath.Join(t.TempDir(), "fake-omlx")
		script := fmt.Sprintf("#!/bin/sh\nprintf '%%s\\n' \"$*\" >> %q\nexec /bin/sleep 60\n", argsLog)
		if err := os.WriteFile(fakeBin, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		waitForArgsLine := func(wantSubstr string) []string {
			t.Helper()
			deadline := time.Now().Add(5 * time.Second)
			for {
				raw, readErr := os.ReadFile(argsLog)
				if readErr == nil {
					trimmed := strings.TrimSpace(string(raw))
					if trimmed != "" {
						lines := strings.Split(trimmed, "\n")
						if strings.Contains(lines[len(lines)-1], wantSubstr) {
							return lines
						}
					}
				}
				if time.Now().After(deadline) {
					raw, _ := os.ReadFile(argsLog)
					t.Fatalf("timed out waiting for argsLog last line containing %q; content=%q", wantSubstr, string(raw))
				}
				time.Sleep(15 * time.Millisecond)
			}
		}

		var bLoaded atomic.Bool
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == "/health":
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case r.URL.Path == "/admin/api/activity":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"active_requests":0}`))
			case r.URL.Path == "/v1/models":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"data":[{"id":"model-a-8b"},{"id":"model-b-8b"}]}`))
			case r.URL.Path == "/admin/api/models":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"models": []map[string]any{
						{"id": "model-a-8b", "loaded": true, "context_length": 32768},
						{"id": "model-b-8b", "loaded": bLoaded.Load(), "context_length": 32768},
					},
				})
			case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
				if strings.Contains(r.URL.Path, "model-b-8b") {
					bLoaded.Store(true)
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
			BinaryPath:            fakeBin,
			Host:                  "127.0.0.1",
			Port:                  freeLoopbackPort(t),
			HTTPClient:            newForwardingHTTPClientForFakeOMLX(t, srv),
			TotalMemoryBytes:      24 << 30,
			MemoryGuardGB:         15,
			HotCacheMaxSize:       "1GB",
			PagedSSDCacheMaxSize:  "32GB",
			MaxConcurrentRequests: 2,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := backend.Start(context.Background(), nil); err != nil {
			t.Fatalf("backend.Start: %v", err)
		}
		waitForArgsLine("--memory-guard-gb 15")
		t.Cleanup(func() {
			stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = backend.Stop(stopCtx)
		})

		lib := New(Options{
			StateDirectory:    stateDir,
			Backends:          []LocalModelBackend{backend},
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
		t.Cleanup(lib.Close)
		lib.Refresh(context.Background())

		var modelA, modelB string
		for _, m := range lib.Snapshot().Models {
			if strings.Contains(m.ID, "model-a") {
				modelA = m.ID
			} else {
				modelB = m.ID
			}
		}

		handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
			StateDir: stateDir,
			Library:  lib,
		})

		// Hold A's load reservation so A's immediate PUT applies 18 GB then queues.
		lib.mu.Lock()
		heldA, ok := lib.tryAcquireLoadReservationLocked(modelA, "manual")
		lib.mu.Unlock()
		if !ok || heldA == nil {
			t.Fatal("failed to acquire load reservation for model A")
		}
		defer lib.releaseLoadReservation(heldA)

		ctxA, cancelA := context.WithCancel(context.Background())
		recACh := make(chan *httptest.ResponseRecorder, 1)
		go func() {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(
				http.MethodPut,
				"/v1/local-models/presets",
				strings.NewReader(`{"model_id":"`+modelA+`","apply_now":true,"preset":{"memory_guard_gb":18}}`),
			).WithContext(ctxA)
			handler.ServeHTTP(rec, req)
			recACh <- rec
		}()

		// Wait until A has restarted oMLX to 18 GB and queued behind heldA.
		deadline := time.Now().Add(8 * time.Second)
		for {
			lib.mu.Lock()
			genA := lib.activePresetGen[modelA]
			lib.mu.Unlock()
			if genA > 0 && backend.CurrentRestartTuning().MemoryGuardGB == 18 {
				break
			}
			if time.Now().After(deadline) {
				cancelA()
				t.Fatalf("timed out waiting for A to queue at 18 GB (guard=%d)", backend.CurrentRestartTuning().MemoryGuardGB)
			}
			time.Sleep(15 * time.Millisecond)
		}
		waitForArgsLine("--memory-guard-gb 18")

		// Save deferred 9 GB for idle B and load B via ordinary Library.Act(ActionLoad).
		recDefB := httptest.NewRecorder()
		handler.ServeHTTP(recDefB, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelB+`","apply_now":false,"preset":{"memory_guard_gb":9}}`),
		))
		if recDefB.Code != http.StatusOK {
			cancelA()
			t.Fatalf("deferred PUT B 9 GB failed: %d %s", recDefB.Code, recDefB.Body.String())
		}
		refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: modelB}, time.Now().Add(15*time.Second))
		if !answered || refusal != nil {
			cancelA()
			t.Fatalf("Act(ActionLoad, B) failed: answered=%v refusal=%+v", answered, refusal)
		}
		if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 9 {
			cancelA()
			t.Fatalf("expected 9 GB after B Act(ActionLoad), got %d", got)
		}
		linesBeforeCancel := waitForArgsLine("--memory-guard-gb 9")

		// Cancel queued A -> A returns 500, MUST NOT roll back B's 9 GB!
		cancelA()
		recA := <-recACh
		if recA.Code != http.StatusInternalServerError {
			t.Fatalf("expected 500 for cancelled queued A, got %d %s", recA.Code, recA.Body.String())
		}

		if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 9 {
			t.Fatalf("cancelled A rolled back B's shared oMLX guard: got %d, want 9", got)
		}
		if ov := backend.SnapshotModelGuardOverride(); ov == nil || ov.MemoryGuardGB == nil || *ov.MemoryGuardGB != 9 {
			t.Fatalf("B's guard override metadata lost: got %+v, want 9 GB", ov)
		}
		if owner := backend.TuningOwnerModel(); owner != modelB {
			t.Fatalf("expected tuningOwnerModel=%q, got %q", modelB, owner)
		}
		if !backend.Running() {
			t.Fatal("expected managed oMLX subprocess running at 9 GB after cancelled A")
		}
		rawArgs, err := os.ReadFile(argsLog)
		if err != nil {
			t.Fatalf("read argsLog: %v", err)
		}
		lines := strings.Split(strings.TrimSpace(string(rawArgs)), "\n")
		if len(lines) != len(linesBeforeCancel) || !strings.Contains(lines[len(lines)-1], "--memory-guard-gb 9") {
			t.Fatalf("last oMLX subprocess launch args were clobbered: before=%d after=%d lines=%q", len(linesBeforeCancel), len(lines), lines)
		}
	})

	// Subtest 2 (TestR5GuardAct): A's immediate PUT 18 GB pauses inside /load,
	// idle B loads 9 GB via Library.Act(ActionLoad), then A's /load returns 500.
	t.Run("failed_500_reload_after_sibling_action_load", func(t *testing.T) {
		stateDir := t.TempDir()
		var bLoaded atomic.Bool
		loadAEntered := make(chan struct{}, 2)
		releaseLoadA := make(chan struct{})

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == "/v1/models":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"data":[{"id":"model-a-8b"},{"id":"model-b-8b"}]}`))
			case r.URL.Path == "/admin/api/models":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"models": []map[string]any{
						{"id": "model-a-8b", "loaded": true, "context_length": 32768},
						{"id": "model-b-8b", "loaded": bLoaded.Load(), "context_length": 32768},
					},
				})
			case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
				if strings.Contains(r.URL.Path, "model-a-8b") {
					select {
					case loadAEntered <- struct{}{}:
					default:
					}
					<-releaseLoadA
					w.WriteHeader(http.StatusInternalServerError)
					_, _ = w.Write([]byte(`{"error":"model-a load failed"}`))
					return
				}
				bLoaded.Store(true)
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
			t.Fatal(err)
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

		var modelA, modelB string
		for _, m := range lib.Snapshot().Models {
			if strings.Contains(m.ID, "model-a") {
				modelA = m.ID
			} else {
				modelB = m.ID
			}
		}

		restartOpts := OMLXRestartTuningOptions{
			ActiveRequests: func(context.Context) (int, error) { return 0, nil },
			StopFn:         func(context.Context) error { return nil },
			StartFn:        func(context.Context, OMLXConfig, map[string]string) error { return nil },
			HealthFn:       func(context.Context) bool { return true },
		}
		handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
			StateDir:           stateDir,
			Library:            lib,
			OMLXRestartOptions: restartOpts,
		})

		recACh := make(chan *httptest.ResponseRecorder, 1)
		go func() {
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(
				http.MethodPut,
				"/v1/local-models/presets",
				strings.NewReader(`{"model_id":"`+modelA+`","apply_now":true,"preset":{"memory_guard_gb":18}}`),
			))
			recACh <- rec
		}()
		select {
		case <-loadAEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for A to enter /load")
		}

		recDefB := httptest.NewRecorder()
		handler.ServeHTTP(recDefB, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelB+`","apply_now":false,"preset":{"memory_guard_gb":9}}`),
		))
		if recDefB.Code != http.StatusOK {
			close(releaseLoadA)
			t.Fatalf("deferred PUT B failed: %d %s", recDefB.Code, recDefB.Body.String())
		}
		refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: modelB}, time.Now().Add(5*time.Second))
		if !answered || refusal != nil {
			close(releaseLoadA)
			t.Fatalf("Act(ActionLoad, B) failed: answered=%v refusal=%+v", answered, refusal)
		}

		// Fail A's /load 500 -> A must NOT roll back B's 9 GB!
		close(releaseLoadA)
		recA := <-recACh
		if recA.Code != http.StatusInternalServerError {
			t.Fatalf("expected 500 for failed A PUT, got %d %s", recA.Code, recA.Body.String())
		}
		if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 9 {
			t.Fatalf("failed A rolled back B's 9 GB limit: got %d, want 9", got)
		}
		if ov := backend.SnapshotModelGuardOverride(); ov == nil || ov.MemoryGuardGB == nil || *ov.MemoryGuardGB != 9 {
			t.Fatalf("B's guard override metadata lost: got %+v", ov)
		}
		if owner := backend.TuningOwnerModel(); owner != modelB {
			t.Fatalf("expected tuningOwnerModel=%q, got %q", modelB, owner)
		}
	})
}

func TestR6P1_1_StandaloneGlobalResetRollbackDoesNotOverwriteUnloadedAndReloadedModelA(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	var (
		aLoaded      atomic.Bool
		aLoads       atomic.Int32
		pauseBLoad   atomic.Bool
		bLoadEntered = make(chan struct{}, 2)
		releaseBLoad = make(chan struct{})
	)
	aLoaded.Store(true)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"model-a-8b"},{"id":"model-b-8b"}]}`))
		case r.URL.Path == "/admin/api/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{
					{"id": "model-a-8b", "loaded": aLoaded.Load(), "context_length": 32768},
					{"id": "model-b-8b", "loaded": true, "context_length": 32768},
				},
			})
		case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/unload"):
			if strings.Contains(r.URL.Path, "model-a-8b") {
				aLoaded.Store(false)
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
		case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
			if strings.Contains(r.URL.Path, "model-a-8b") {
				aLoads.Add(1)
				aLoaded.Store(true)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"ok":true}`))
				return
			}
			if strings.Contains(r.URL.Path, "model-b-8b") && pauseBLoad.Load() {
				select {
				case bLoadEntered <- struct{}{}:
				default:
				}
				<-releaseBLoad
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"error":"model-b reload failed"}`))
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
		t.Fatal(err)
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

	var modelA, modelB string
	for _, m := range lib.Snapshot().Models {
		if strings.Contains(m.ID, "model-a") {
			modelA = m.ID
		} else {
			modelB = m.ID
		}
	}
	if modelA == "" || modelB == "" {
		t.Fatalf("missing model IDs: A=%q B=%q", modelA, modelB)
	}

	handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
	})

	// Seed both A and B with context_length=8192, max_tokens=1234.
	for _, id := range []string{modelA, modelB} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+id+`","apply_now":true,"preset":{"context_length":8192,"max_tokens":1234}}`),
		))
		if rec.Code != http.StatusOK {
			t.Fatalf("seed PUT %s failed: %d %s", id, rec.Code, rec.Body.String())
		}
	}

	readPiMax := func(substr string) int {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join(stateDir, "pi-home", ".pi", "agent", "models.json"))
		if err != nil {
			t.Fatalf("read models.json: %v", err)
		}
		var doc struct {
			Providers map[string]struct {
				Models []struct {
					ID        string `json:"id"`
					MaxTokens int    `json:"maxTokens"`
				} `json:"models"`
			} `json:"providers"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("parse models.json: %v", err)
		}
		for _, prov := range doc.Providers {
			for _, m := range prov.Models {
				if strings.Contains(m.ID, substr) {
					return m.MaxTokens
				}
			}
		}
		t.Fatalf("model %q not found in Pi models.json", substr)
		return 0
	}

	aLoads.Store(0)
	pauseBLoad.Store(true)
	delCh := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/v1/local-models/presets?apply_now=true", nil))
		delCh <- rec
	}()

	select {
	case <-bLoadEntered:
	case <-time.After(5 * time.Second):
		close(releaseBLoad)
		t.Fatal("timed out waiting for B /load during standalone global DELETE")
	}

	// Deferred PUT 16384/3333 on A, then real Unload + real Load on A.
	recDefA := httptest.NewRecorder()
	handler.ServeHTTP(recDefA, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(`{"model_id":"`+modelA+`","apply_now":false,"preset":{"context_length":16384,"max_tokens":3333}}`),
	))
	if recDefA.Code != http.StatusOK {
		close(releaseBLoad)
		t.Fatalf("deferred PUT A failed: %d %s", recDefA.Code, recDefA.Body.String())
	}
	if refusal, answered := lib.Act(context.Background(), Action{Name: ActionUnload, Model: modelA}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
		close(releaseBLoad)
		t.Fatalf("Act(ActionUnload, A) failed: answered=%v refusal=%+v", answered, refusal)
	}
	if refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: modelA}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
		close(releaseBLoad)
		t.Fatalf("Act(ActionLoad, A) failed: answered=%v refusal=%+v", answered, refusal)
	}

	assertModelA := func(phase string) {
		t.Helper()
		savedA, ok, err := lib.PresetStore().Get(modelA)
		if err != nil || !ok || savedA.MaxTokens == nil || *savedA.MaxTokens != 3333 {
			t.Fatalf("%s: disk A corrupted: ok=%v err=%v saved=%+v", phase, ok, err, savedA)
		}
		rtA, okA := lib.PresetForRuntimeModel(modelA)
		if !okA || rtA.MaxTokens == nil || *rtA.MaxTokens != 3333 {
			t.Fatalf("%s: runtime A corrupted: ok=%v rt=%+v", phase, okA, rtA)
		}
		if got := readPiMax("model-a"); got != 3333 {
			t.Fatalf("%s: Pi A maxTokens=%d want 3333", phase, got)
		}
		if ctxA, okCtx := backend.ModelContextPreset(modelA); !okCtx || ctxA != 16384 {
			t.Fatalf("%s: oMLX context A=%d (ok=%v) want 16384", phase, ctxA, okCtx)
		}
	}

	assertModelA("before B fails")

	// Fail B's /load 500 -> global DELETE returns 500.
	close(releaseBLoad)
	recDel := <-delCh
	if recDel.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 from failed global DELETE, got %d %s", recDel.Code, recDel.Body.String())
	}

	// Verify A kept its freshly reloaded 16384/3333 session, Pi, and context,
	// with strictly 2 total A loads (reset + fresh load), and B restored 8192/1234.
	assertModelA("after global DELETE 500")
	lib.Refresh(context.Background())
	assertModelA("after trailing Refresh")

	if got := aLoads.Load(); got != 2 {
		t.Fatalf("expected exactly 2 A /load calls since global reset started, got %d", got)
	}
	if savedB, ok, err := lib.PresetStore().Get(modelB); err != nil || !ok || savedB.MaxTokens == nil || *savedB.MaxTokens != 1234 {
		t.Fatalf("disk B not restored: ok=%v err=%v saved=%+v", ok, err, savedB)
	}
	if rtB, okB := lib.PresetForRuntimeModel(modelB); !okB || rtB.MaxTokens == nil || *rtB.MaxTokens != 1234 {
		t.Fatalf("runtime B not restored: ok=%v rt=%+v", okB, rtB)
	}
	if got := readPiMax("model-b"); got != 1234 {
		t.Fatalf("Pi B maxTokens=%d want 1234", got)
	}
	if ctxB, okCtx := backend.ModelContextPreset(modelB); !okCtx || ctxB != 8192 {
		t.Fatalf("oMLX context B=%d (ok=%v) want 8192", ctxB, okCtx)
	}
}

func TestR6P1_2_ImmediatePutNoOpPreApplyAndStaleFenceSnapshotNeverOverwriteNewerOwnerB(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell placeholder binary test")
	}

	setupSubprocessFixture := func(t *testing.T, onLoad func(modelID string) int, onRuntimeChanged func()) (
		stateDir string,
		argsLog string,
		backend *OMLXBackend,
		lib *Library,
		handler http.Handler,
		modelA, modelB string,
		bLoaded *atomic.Bool,
		waitArgs func(wantSubstr string) []string,
		readArgs func() []string,
	) {
		t.Helper()
		stateDir = t.TempDir()
		argsLog = filepath.Join(t.TempDir(), "omlx-args.log")
		fakeBin := filepath.Join(t.TempDir(), "fake-omlx")
		script := fmt.Sprintf("#!/bin/sh\nprintf '%%s\\n' \"$*\" >> %q\nexec /bin/sleep 60\n", argsLog)
		if err := os.WriteFile(fakeBin, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		readArgs = func() []string {
			t.Helper()
			raw, err := os.ReadFile(argsLog)
			if err != nil {
				t.Fatalf("read argsLog: %v", err)
			}
			trimmed := strings.TrimSpace(string(raw))
			if trimmed == "" {
				return nil
			}
			return strings.Split(trimmed, "\n")
		}
		waitArgs = func(wantSubstr string) []string {
			t.Helper()
			deadline := time.Now().Add(5 * time.Second)
			for {
				if raw, err := os.ReadFile(argsLog); err == nil {
					trimmed := strings.TrimSpace(string(raw))
					if trimmed != "" {
						lines := strings.Split(trimmed, "\n")
						if strings.Contains(lines[len(lines)-1], wantSubstr) {
							return lines
						}
					}
				}
				if time.Now().After(deadline) {
					raw, _ := os.ReadFile(argsLog)
					t.Fatalf("timed out waiting for argsLog last line containing %q; content=%q", wantSubstr, string(raw))
				}
				time.Sleep(15 * time.Millisecond)
			}
		}

		bLoaded = &atomic.Bool{}
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == "/health":
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case r.URL.Path == "/admin/api/activity":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"active_requests":0}`))
			case r.URL.Path == "/v1/models":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"data":[{"id":"model-a-8b"},{"id":"model-b-8b"}]}`))
			case r.URL.Path == "/admin/api/models":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"models": []map[string]any{
						{"id": "model-a-8b", "loaded": true, "context_length": 32768},
						{"id": "model-b-8b", "loaded": bLoaded.Load(), "context_length": 32768},
					},
				})
			case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
				id := "model-a-8b"
				if strings.Contains(r.URL.Path, "model-b-8b") {
					id = "model-b-8b"
				}
				status := http.StatusOK
				if onLoad != nil {
					status = onLoad(id)
				}
				if status == http.StatusOK && id == "model-b-8b" {
					bLoaded.Store(true)
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(status)
				if status == http.StatusOK {
					_, _ = w.Write([]byte(`{"ok":true}`))
				} else {
					_, _ = w.Write([]byte(`{"error":"injected load failure"}`))
				}
			default:
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{}`))
			}
		}))
		t.Cleanup(srv.Close)

		var err error
		backend, err = NewOMLXBackend(OMLXConfig{
			BinaryPath:            fakeBin,
			Host:                  "127.0.0.1",
			Port:                  freeLoopbackPort(t),
			HTTPClient:            newForwardingHTTPClientForFakeOMLX(t, srv),
			TotalMemoryBytes:      24 << 30,
			MemoryGuardGB:         15,
			HotCacheMaxSize:       "1GB",
			PagedSSDCacheMaxSize:  "32GB",
			MaxConcurrentRequests: 2,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := backend.Start(context.Background(), nil); err != nil {
			t.Fatalf("backend.Start: %v", err)
		}
		waitArgs("--memory-guard-gb 15")
		t.Cleanup(func() {
			stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = backend.Stop(stopCtx)
		})

		lib = New(Options{
			StateDirectory:    stateDir,
			Backends:          []LocalModelBackend{backend},
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
			RuntimeChanged:    onRuntimeChanged,
		})
		t.Cleanup(lib.Close)
		lib.Refresh(context.Background())

		for _, m := range lib.Snapshot().Models {
			if strings.Contains(m.ID, "model-a") {
				modelA = m.ID
			} else {
				modelB = m.ID
			}
		}
		handler = NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
			StateDir: stateDir,
			Library:  lib,
		})
		return
	}

	assertGuardSeqAndOwnerB := func(t *testing.T, backend *OMLXBackend, modelB string, lines []string, wantGuardSeq []string) {
		t.Helper()
		if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 9 {
			t.Fatalf("final MemoryGuardGB=%d want 9", got)
		}
		if ov := backend.SnapshotModelGuardOverride(); ov == nil || ov.MemoryGuardGB == nil || *ov.MemoryGuardGB != 9 {
			t.Fatalf("final SnapshotModelGuardOverride=%+v want 9 GB", ov)
		}
		if owner := backend.TuningOwnerModel(); owner != modelB {
			t.Fatalf("final TuningOwnerModel=%q want %q", owner, modelB)
		}
		if len(lines) != len(wantGuardSeq) {
			t.Fatalf("unexpected oMLX subprocess launch count: got %d (%q), want %d (%v)", len(lines), lines, len(wantGuardSeq), wantGuardSeq)
		}
		for i, want := range wantGuardSeq {
			if !strings.Contains(lines[i], want) {
				t.Fatalf("launch[%d]=%q missing %q", i, lines[i], want)
			}
		}
	}

	// Timing 1: Direct reservation held on A; A immediate PUT max_tokens=2222
	// (no guard change, epoch==0); B loads 9 GB; release A -> A fails without
	// restarting oMLX back to 15 GB.
	t.Run("reservation_held_noop_max_tokens_epoch_zero", func(t *testing.T) {
		_, _, backend, lib, handler, modelA, modelB, _, waitArgs, readArgs := setupSubprocessFixture(t, nil, nil)

		lib.mu.Lock()
		heldA, ok := lib.tryAcquireLoadReservationLocked(modelA, "manual")
		lib.mu.Unlock()
		if !ok || heldA == nil {
			t.Fatal("failed to hold load reservation for A")
		}

		recACh := make(chan *httptest.ResponseRecorder, 1)
		go func() {
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(
				http.MethodPut,
				"/v1/local-models/presets",
				strings.NewReader(`{"model_id":"`+modelA+`","apply_now":true,"preset":{"max_tokens":2222}}`),
			))
			recACh <- rec
		}()

		// Wait until A has pre-applied (epoch still 0) and queued on heldA.
		deadline := time.Now().Add(5 * time.Second)
		for {
			lib.mu.Lock()
			genA := lib.activePresetGen[modelA]
			lib.mu.Unlock()
			if genA > 0 {
				break
			}
			if time.Now().After(deadline) {
				lib.releaseLoadReservation(heldA)
				t.Fatal("timed out waiting for A to queue")
			}
			time.Sleep(10 * time.Millisecond)
		}

		recDefB := httptest.NewRecorder()
		handler.ServeHTTP(recDefB, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelB+`","apply_now":false,"preset":{"memory_guard_gb":9}}`),
		))
		if recDefB.Code != http.StatusOK {
			lib.releaseLoadReservation(heldA)
			t.Fatalf("deferred PUT B failed: %d %s", recDefB.Code, recDefB.Body.String())
		}
		if refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: modelB}, time.Now().Add(10*time.Second)); !answered || refusal != nil {
			lib.releaseLoadReservation(heldA)
			t.Fatalf("Act(ActionLoad, B) failed: answered=%v refusal=%+v", answered, refusal)
		}
		waitArgs("--memory-guard-gb 9")

		lib.releaseLoadReservation(heldA)
		recA := <-recACh
		if recA.Code != http.StatusInternalServerError {
			t.Fatalf("expected 500 when A wakes after B updated epoch, got %d %s", recA.Code, recA.Body.String())
		}
		assertGuardSeqAndOwnerB(t, backend, modelB, readArgs(), []string{"--memory-guard-gb 15", "--memory-guard-gb 9"})
	})

	// Timing 2: Real Act(ActionLoad, A) paused inside RuntimeChanged while still
	// holding A's load reservation; A immediate PUT max_tokens=2222 (epoch==0);
	// B loads 9 GB; release RuntimeChanged -> A fails without restarting to 15 GB.
	t.Run("runtime_changed_pause_noop_max_tokens_epoch_zero", func(t *testing.T) {
		var (
			armPause atomic.Bool
			rcCalls  atomic.Int32
		)
		rcEntered := make(chan struct{}, 1)
		rcRelease := make(chan struct{})
		onRC := func() {
			if armPause.Load() && rcCalls.Add(1) == 1 {
				rcEntered <- struct{}{}
				<-rcRelease
			}
		}
		_, _, backend, lib, handler, modelA, modelB, _, waitArgs, readArgs := setupSubprocessFixture(t, nil, onRC)

		armPause.Store(true)
		if refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: modelA}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
			close(rcRelease)
			t.Fatalf("real Act(ActionLoad, A) failed: answered=%v refusal=%+v", answered, refusal)
		}
		select {
		case <-rcEntered:
		case <-time.After(5 * time.Second):
			close(rcRelease)
			t.Fatal("timed out waiting for RuntimeChanged pause")
		}

		lib.mu.Lock()
		prevGenA := lib.activePresetGen[modelA]
		lib.mu.Unlock()

		recACh := make(chan *httptest.ResponseRecorder, 1)
		go func() {
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(
				http.MethodPut,
				"/v1/local-models/presets",
				strings.NewReader(`{"model_id":"`+modelA+`","apply_now":true,"preset":{"max_tokens":2222}}`),
			))
			recACh <- rec
		}()

		deadline := time.Now().Add(5 * time.Second)
		for {
			lib.mu.Lock()
			genA := lib.activePresetGen[modelA]
			lib.mu.Unlock()
			if genA > prevGenA {
				break
			}
			if time.Now().After(deadline) {
				close(rcRelease)
				t.Fatal("timed out waiting for A PUT to queue behind real load reservation")
			}
			time.Sleep(10 * time.Millisecond)
		}

		recDefB := httptest.NewRecorder()
		handler.ServeHTTP(recDefB, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelB+`","apply_now":false,"preset":{"memory_guard_gb":9}}`),
		))
		if recDefB.Code != http.StatusOK {
			close(rcRelease)
			t.Fatalf("deferred PUT B failed: %d %s", recDefB.Code, recDefB.Body.String())
		}
		if refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: modelB}, time.Now().Add(10*time.Second)); !answered || refusal != nil {
			close(rcRelease)
			t.Fatalf("Act(ActionLoad, B) failed: answered=%v refusal=%+v", answered, refusal)
		}
		waitArgs("--memory-guard-gb 9")

		close(rcRelease)
		recA := <-recACh
		if recA.Code != http.StatusInternalServerError {
			t.Fatalf("expected 500 when queued A wakes after B updated epoch, got %d %s", recA.Code, recA.Body.String())
		}
		assertGuardSeqAndOwnerB(t, backend, modelB, readArgs(), []string{"--memory-guard-gb 15", "--memory-guard-gb 9"})
	})

	// Timing 3: A immediate PUT 18 GB pauses right at restartFenceHook BEFORE
	// entering b.tuningMu; B loads 9 GB (owner=B, epoch=1); release A -> A
	// captures B's 9 GB baseline inside b.tuningMu, restarts 9->18, A's /load
	// returns 500, and A rolls back to B's 9 GB (NOT stale 15 GB!).
	t.Run("paused_at_restart_fence_stale_baseline_18gb_vs_9gb", func(t *testing.T) {
		var failALoad atomic.Bool
		failALoad.Store(true)
		onLoad := func(id string) int {
			if id == "model-a-8b" && failALoad.Load() {
				return http.StatusInternalServerError
			}
			return http.StatusOK
		}
		_, _, backend, lib, handler, modelA, modelB, _, waitArgs, readArgs := setupSubprocessFixture(t, onLoad, nil)

		origFence := backend.restartFenceHook()
		var fenceCalls atomic.Int32
		fenceEntered := make(chan struct{}, 1)
		fenceRelease := make(chan struct{})
		backend.setRestartFenceHook(func(reason string) (func(), error) {
			if fenceCalls.Add(1) == 1 {
				fenceEntered <- struct{}{}
				<-fenceRelease
			}
			if origFence != nil {
				return origFence(reason)
			}
			return func() {}, nil
		})

		recACh := make(chan *httptest.ResponseRecorder, 1)
		go func() {
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(
				http.MethodPut,
				"/v1/local-models/presets",
				strings.NewReader(`{"model_id":"`+modelA+`","apply_now":true,"preset":{"memory_guard_gb":18}}`),
			))
			recACh <- rec
		}()

		select {
		case <-fenceEntered:
		case <-time.After(5 * time.Second):
			close(fenceRelease)
			t.Fatal("timed out waiting for A to pause at restart fence")
		}

		// While A is paused before acquiring b.tuningMu, B loads 9 GB.
		recDefB := httptest.NewRecorder()
		handler.ServeHTTP(recDefB, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelB+`","apply_now":false,"preset":{"memory_guard_gb":9}}`),
		))
		if recDefB.Code != http.StatusOK {
			close(fenceRelease)
			t.Fatalf("deferred PUT B failed: %d %s", recDefB.Code, recDefB.Body.String())
		}
		if refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: modelB}, time.Now().Add(10*time.Second)); !answered || refusal != nil {
			close(fenceRelease)
			t.Fatalf("Act(ActionLoad, B) failed: answered=%v refusal=%+v", answered, refusal)
		}
		waitArgs("--memory-guard-gb 9")
		if backend.TuningOwnerModel() != modelB || backend.TuningEpoch() != 1 {
			close(fenceRelease)
			t.Fatalf("expected B as owner at epoch 1 before releasing A; owner=%q epoch=%d", backend.TuningOwnerModel(), backend.TuningEpoch())
		}

		close(fenceRelease)
		recA := <-recACh
		if recA.Code != http.StatusInternalServerError {
			t.Fatalf("expected 500 for failed A /load, got %d %s", recA.Code, recA.Body.String())
		}
		lines := waitArgs("--memory-guard-gb 9")
		if len(lines) < 4 {
			lines = readArgs()
		}
		assertGuardSeqAndOwnerB(t, backend, modelB, lines, []string{
			"--memory-guard-gb 15",
			"--memory-guard-gb 9",
			"--memory-guard-gb 18",
			"--memory-guard-gb 9",
		})
	})
}

func TestR6P2_1_StandaloneGlobalDeleteFailureCompensatesSharedOMLXProcessLimitsAndPropagatesErrors(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell placeholder binary test")
	}

	t.Run("restores_9gb_2gb_hot_cache_and_owner_a", func(t *testing.T) {
		stateDir := t.TempDir()
		argsLog := filepath.Join(t.TempDir(), "omlx-args.log")
		fakeBin := filepath.Join(t.TempDir(), "fake-omlx")
		script := fmt.Sprintf("#!/bin/sh\nprintf '%%s\\n' \"$*\" >> %q\nexec /bin/sleep 60\n", argsLog)
		if err := os.WriteFile(fakeBin, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		waitArgs := func(wantSubstrs ...string) []string {
			t.Helper()
			deadline := time.Now().Add(5 * time.Second)
			for {
				if raw, err := os.ReadFile(argsLog); err == nil {
					trimmed := strings.TrimSpace(string(raw))
					if trimmed != "" {
						lines := strings.Split(trimmed, "\n")
						last := lines[len(lines)-1]
						allMatch := true
						for _, w := range wantSubstrs {
							if !strings.Contains(last, w) {
								allMatch = false
								break
							}
						}
						if allMatch {
							return lines
						}
					}
				}
				if time.Now().After(deadline) {
					raw, _ := os.ReadFile(argsLog)
					t.Fatalf("timed out waiting for argsLog last line matching %v; content=%q", wantSubstrs, string(raw))
				}
				time.Sleep(15 * time.Millisecond)
			}
		}

		var failNextLoad atomic.Bool
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == "/health":
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case r.URL.Path == "/admin/api/activity":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"active_requests":0}`))
			case r.URL.Path == "/v1/models":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"data":[{"id":"model-a-8b"}]}`))
			case r.URL.Path == "/admin/api/models":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"models": []map[string]any{
						{"id": "model-a-8b", "loaded": true, "context_length": 32768},
					},
				})
			case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
				if failNextLoad.Load() {
					w.WriteHeader(http.StatusInternalServerError)
					_, _ = w.Write([]byte(`{"error":"global delete reload failed"}`))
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
			BinaryPath:            fakeBin,
			Host:                  "127.0.0.1",
			Port:                  freeLoopbackPort(t),
			HTTPClient:            newForwardingHTTPClientForFakeOMLX(t, srv),
			TotalMemoryBytes:      24 << 30,
			MemoryGuardGB:         15,
			HotCacheMaxSize:       "1GB",
			PagedSSDCacheMaxSize:  "32GB",
			MaxConcurrentRequests: 2,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := backend.Start(context.Background(), nil); err != nil {
			t.Fatalf("backend.Start: %v", err)
		}
		waitArgs("--memory-guard-gb 15", "--hot-cache-max-size 1GB")
		t.Cleanup(func() {
			stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = backend.Stop(stopCtx)
		})

		lib := New(Options{
			StateDirectory:    stateDir,
			Backends:          []LocalModelBackend{backend},
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
		t.Cleanup(lib.Close)
		lib.Refresh(context.Background())

		modelA := lib.Snapshot().Models[0].ID
		// Standalone handler without Daemon OnResetDefaults callback.
		handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
			StateDir: stateDir,
			Library:  lib,
		})

		recPut := httptest.NewRecorder()
		handler.ServeHTTP(recPut, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelA+`","apply_now":true,"preset":{"memory_guard_gb":9,"hot_cache_max_size":"2GB","max_tokens":1234}}`),
		))
		if recPut.Code != http.StatusOK {
			t.Fatalf("PUT A 9GB/2GB failed: %d %s", recPut.Code, recPut.Body.String())
		}
		waitArgs("--memory-guard-gb 9", "--hot-cache-max-size 2GB")

		// Fail A's reload during standalone global DELETE ?apply_now=true.
		failNextLoad.Store(true)
		recDel := httptest.NewRecorder()
		handler.ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete, "/v1/local-models/presets?apply_now=true", nil))
		if recDel.Code != http.StatusInternalServerError {
			t.Fatalf("expected 500 on failed global DELETE, got %d %s", recDel.Code, recDel.Body.String())
		}
		lib.Refresh(context.Background())

		lines := waitArgs("--memory-guard-gb 9", "--hot-cache-max-size 2GB")
		if len(lines) != 4 {
			t.Fatalf("expected 4 subprocess launches (15/1 -> 9/2 -> 15/1 -> 9/2), got %d: %q", len(lines), lines)
		}
		if !strings.Contains(lines[2], "--memory-guard-gb 15") || !strings.Contains(lines[2], "--hot-cache-max-size 1GB") {
			t.Fatalf("expected 3rd launch to reset to 15/1 before rollback, got %q", lines[2])
		}
		tuning := backend.CurrentRestartTuning()
		if tuning.MemoryGuardGB != 9 || tuning.HotCacheMaxSize != "2GB" {
			t.Fatalf("process limits not restored: got %+v want 9GB/2GB", tuning)
		}
		if owner := backend.TuningOwnerModel(); owner != modelA {
			t.Fatalf("owner not restored: got %q want %q", owner, modelA)
		}
		if ov := backend.SnapshotModelGuardOverride(); ov == nil || ov.MemoryGuardGB == nil || *ov.MemoryGuardGB != 9 || ov.HotCacheMaxSize != "2GB" {
			t.Fatalf("override metadata not restored: got %+v", ov)
		}
		if savedA, ok, err := lib.PresetStore().Get(modelA); err != nil || !ok || savedA.MemoryGuardGB == nil || *savedA.MemoryGuardGB != 9 || savedA.HotCacheMaxSize != "2GB" {
			t.Fatalf("disk preset not restored: ok=%v err=%v saved=%+v", ok, err, savedA)
		}
		if rtA, ok := lib.PresetForRuntimeModel(modelA); !ok || rtA.MemoryGuardGB == nil || *rtA.MemoryGuardGB != 9 || rtA.HotCacheMaxSize != "2GB" {
			t.Fatalf("runtime preset not restored: ok=%v rt=%+v", ok, rtA)
		}
	})

	t.Run("propagates_omlx_rollback_error_to_caller", func(t *testing.T) {
		stateDir := t.TempDir()
		var failNextLoad atomic.Bool
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == "/health":
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case r.URL.Path == "/v1/models":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"data":[{"id":"model-a-8b"}]}`))
			case r.URL.Path == "/admin/api/models":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"models": []map[string]any{
						{"id": "model-a-8b", "loaded": true, "context_length": 32768},
					},
				})
			case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
				if failNextLoad.Load() {
					w.WriteHeader(http.StatusInternalServerError)
					_, _ = w.Write([]byte(`{"error":"reload failed"}`))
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
			t.Fatal(err)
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

		modelA := lib.Snapshot().Models[0].ID
		var failRollbackRestart atomic.Bool
		handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
			StateDir: stateDir,
			Library:  lib,
			OMLXRestartOptions: OMLXRestartTuningOptions{
				StopFn:   func(context.Context) error { return nil },
				HealthFn: func(context.Context) bool { return true },
				StartFn: func(_ context.Context, cfg OMLXConfig, _ map[string]string) error {
					if failRollbackRestart.Load() && cfg.MemoryGuardGB == 9 {
						return errors.New("injected rollback restart failure")
					}
					return nil
				},
			},
		})

		recPut := httptest.NewRecorder()
		handler.ServeHTTP(recPut, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelA+`","apply_now":true,"preset":{"memory_guard_gb":9,"hot_cache_max_size":"2GB","max_tokens":1234}}`),
		))
		if recPut.Code != http.StatusOK {
			t.Fatalf("seed PUT failed: %d %s", recPut.Code, recPut.Body.String())
		}

		failNextLoad.Store(true)
		failRollbackRestart.Store(true)
		recDel := httptest.NewRecorder()
		handler.ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete, "/v1/local-models/presets?apply_now=true", nil))
		if recDel.Code != http.StatusInternalServerError {
			t.Fatalf("expected 500, got %d %s", recDel.Code, recDel.Body.String())
		}
		if !strings.Contains(recDel.Body.String(), "omlx runtime rollback") || !strings.Contains(recDel.Body.String(), "injected rollback restart failure") {
			t.Fatalf("expected caller error to include omlx rollback failure, got %s", recDel.Body.String())
		}
	})
}

func TestR7P1_1_EpochFenceAcrossLoadModelAdmissionAndCompletionPreservesNewerOwnerB(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell placeholder binary test")
	}

	makeFakeOMLX := func(t *testing.T) (fakeBin, argsLog string, waitArgs func(wantSubstr string) []string, readArgs func() []string) {
		t.Helper()
		argsLog = filepath.Join(t.TempDir(), "omlx-args.log")
		fakeBin = filepath.Join(t.TempDir(), "fake-omlx")
		script := fmt.Sprintf("#!/bin/sh\nprintf '%%s\\n' \"$*\" >> %q\nexec /bin/sleep 60\n", argsLog)
		if err := os.WriteFile(fakeBin, []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		readArgs = func() []string {
			t.Helper()
			raw, err := os.ReadFile(argsLog)
			if err != nil {
				t.Fatalf("read argsLog: %v", err)
			}
			trimmed := strings.TrimSpace(string(raw))
			if trimmed == "" {
				return nil
			}
			return strings.Split(trimmed, "\n")
		}
		waitArgs = func(wantSubstr string) []string {
			t.Helper()
			deadline := time.Now().Add(5 * time.Second)
			for {
				if raw, err := os.ReadFile(argsLog); err == nil {
					trimmed := strings.TrimSpace(string(raw))
					if trimmed != "" {
						lines := strings.Split(trimmed, "\n")
						if strings.Contains(lines[len(lines)-1], wantSubstr) {
							return lines
						}
					}
				}
				if time.Now().After(deadline) {
					raw, _ := os.ReadFile(argsLog)
					t.Fatalf("timed out waiting for argsLog last line containing %q; content=%q", wantSubstr, string(raw))
				}
				time.Sleep(15 * time.Millisecond)
			}
		}
		return fakeBin, argsLog, waitArgs, readArgs
	}

	// Subtest 1: Direct admission interleave reproducing the exact R7 P1-1
	// window: A pre-applies 18 GB (epoch 1), passes applyExplicitPresetBeforeBackendLoad,
	// then before backend.LoadModel(A) runs B loads 9 GB (owner=B, epoch=2).
	// A's LoadModel MUST fail with errOMLXTuningEpochChanged (0 /load POSTs for A)
	// and B MUST retain 9 GB, owner B, and last launch args --memory-guard-gb 9.
	t.Run("direct_admission_after_apply_explicit_preset_before_backend_load", func(t *testing.T) {
		stateDir := t.TempDir()
		fakeBin, _, waitArgs, readArgs := makeFakeOMLX(t)

		var (
			bLoaded atomic.Bool
			aLoads  atomic.Int32
		)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == "/health":
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case r.URL.Path == "/admin/api/activity":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"active_requests":0}`))
			case r.URL.Path == "/v1/models":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"data":[{"id":"model-a-8b"},{"id":"model-b-8b"}]}`))
			case r.URL.Path == "/admin/api/models":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"models": []map[string]any{
						{"id": "model-a-8b", "loaded": true, "context_length": 32768},
						{"id": "model-b-8b", "loaded": bLoaded.Load(), "context_length": 32768},
					},
				})
			case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
				if strings.Contains(r.URL.Path, "model-a-8b") {
					aLoads.Add(1)
				}
				if strings.Contains(r.URL.Path, "model-b-8b") {
					bLoaded.Store(true)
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
			BinaryPath:            fakeBin,
			Host:                  "127.0.0.1",
			Port:                  freeLoopbackPort(t),
			HTTPClient:            newForwardingHTTPClientForFakeOMLX(t, srv),
			TotalMemoryBytes:      24 << 30,
			MemoryGuardGB:         15,
			HotCacheMaxSize:       "1GB",
			PagedSSDCacheMaxSize:  "32GB",
			MaxConcurrentRequests: 2,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := backend.Start(context.Background(), nil); err != nil {
			t.Fatalf("backend.Start: %v", err)
		}
		waitArgs("--memory-guard-gb 15")
		t.Cleanup(func() {
			stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = backend.Stop(stopCtx)
		})

		lib := New(Options{
			StateDirectory:    stateDir,
			Backends:          []LocalModelBackend{backend},
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
		t.Cleanup(lib.Close)
		lib.Refresh(context.Background())

		var modelA, modelB string
		for _, m := range lib.Snapshot().Models {
			if strings.Contains(m.ID, "model-a") {
				modelA = m.ID
			} else {
				modelB = m.ID
			}
		}

		// 1. A pre-applies 18 GB -> epoch 1.
		gb18 := 18
		presetA := &ModelPreset{MemoryGuardGB: &gb18, MaxTokens: presetUint64Ptr(2222)}
		applyResA, err := backend.ApplyEffectivePresetBeforeLoadWithToken(context.Background(), nil, modelA, presetA, true, OMLXRestartTuningOptions{})
		if err != nil {
			t.Fatalf("ApplyEffectivePresetBeforeLoadWithToken(A, 18GB): %v", err)
		}
		waitArgs("--memory-guard-gb 18")

		// 2. A passes applyExplicitPresetBeforeBackendLoad with preAppliedOMLX=true.
		_, omlxB, explicitRes, err := lib.applyExplicitPresetBeforeBackendLoad(context.Background(), modelA, backend, presetA, true, applyResA.Applied, applyResA.Epoch)
		if err != nil {
			t.Fatalf("applyExplicitPresetBeforeBackendLoad(A): %v", err)
		}

		// 3. Before A enters backend.LoadModel, B saves deferred 9 GB and loads via Act(ActionLoad, B).
		handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
			StateDir: stateDir,
			Library:  lib,
		})
		recDefB := httptest.NewRecorder()
		handler.ServeHTTP(recDefB, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelB+`","apply_now":false,"preset":{"memory_guard_gb":9}}`),
		))
		if recDefB.Code != http.StatusOK {
			t.Fatalf("deferred PUT B failed: %d %s", recDefB.Code, recDefB.Body.String())
		}
		if refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: modelB}, time.Now().Add(10*time.Second)); !answered || refusal != nil {
			t.Fatalf("Act(ActionLoad, B) failed: answered=%v refusal=%+v", answered, refusal)
		}
		waitArgs("--memory-guard-gb 9")

		// 4. Resume A's LoadModel with the fenced epoch context from library.go.
		loadCtx := withExpectedOMLXTuningEpoch(context.Background(), omlxB, explicitRes.Epoch)
		loadErr := backend.LoadModel(loadCtx, modelA)
		if !errors.Is(loadErr, errOMLXTuningEpochChanged) {
			t.Fatalf("expected errOMLXTuningEpochChanged for stale A LoadModel, got %v", loadErr)
		}
		if got := aLoads.Load(); got != 0 {
			t.Fatalf("stale A LoadModel still sent %d /load POST(s), want 0", got)
		}
		if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 9 {
			t.Fatalf("final MemoryGuardGB=%d want 9", got)
		}
		if owner := backend.TuningOwnerModel(); owner != modelB {
			t.Fatalf("final TuningOwnerModel=%q want %q", owner, modelB)
		}
		if ov := backend.SnapshotModelGuardOverride(); ov == nil || ov.MemoryGuardGB == nil || *ov.MemoryGuardGB != 9 {
			t.Fatalf("final SnapshotModelGuardOverride=%+v want 9 GB", ov)
		}
		lines := readArgs()
		wantSeq := []string{"--memory-guard-gb 15", "--memory-guard-gb 18", "--memory-guard-gb 9"}
		if len(lines) != len(wantSeq) {
			t.Fatalf("unexpected launch count %d (%q), want %d (%v)", len(lines), lines, len(wantSeq), wantSeq)
		}
		for i, want := range wantSeq {
			if !strings.Contains(lines[i], want) {
				t.Fatalf("launch[%d]=%q missing %q", i, lines[i], want)
			}
		}
	})

	// Subtest 2: Full HTTP PUT ?apply_now=true -> Library -> OMLXBackend.LoadModel
	// path with a real managed placeholder subprocess. Pausing A inside LoadModel
	// after applyExplicitPresetBeforeBackendLoad passed while B loads 9 GB MUST
	// fail A with HTTP 500, leave A's disk and frozen session clean, and preserve
	// B's 9 GB / owner B / subprocess --memory-guard-gb 9.
	t.Run("full_http_immediate_put_b_takes_over_inside_load_model_with_real_subprocess", func(t *testing.T) {
		stateDir := t.TempDir()
		fakeBin, _, waitArgs, readArgs := makeFakeOMLX(t)

		var (
			bLoaded        atomic.Bool
			aV1Loads       atomic.Int32
			loadAEntered   = make(chan struct{}, 1)
			releaseLoadACh = make(chan struct{})
		)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == "/health":
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case r.URL.Path == "/admin/api/activity":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"active_requests":0}`))
			case r.URL.Path == "/v1/models":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"data":[{"id":"model-a-8b"},{"id":"model-b-8b"}]}`))
			case r.URL.Path == "/admin/api/models":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"models": []map[string]any{
						{"id": "model-a-8b", "loaded": true, "context_length": 32768},
						{"id": "model-b-8b", "loaded": bLoaded.Load(), "context_length": 32768},
					},
				})
			case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/admin/api/models/model-a-8b/load"):
				select {
				case loadAEntered <- struct{}{}:
				default:
				}
				select {
				case <-releaseLoadACh:
				case <-r.Context().Done():
					return
				}
				// Returning 404 exercises prePostGuard() before any /v1/models fallback POST.
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"error":"not found"}`))
			case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/v1/models/model-a-8b/load"):
				aV1Loads.Add(1)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"ok":true}`))
			case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "model-b-8b") && strings.Contains(r.URL.Path, "/load"):
				bLoaded.Store(true)
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"ok":true}`))
			default:
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{}`))
			}
		}))
		defer srv.Close()

		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:            fakeBin,
			Host:                  "127.0.0.1",
			Port:                  freeLoopbackPort(t),
			HTTPClient:            newForwardingHTTPClientForFakeOMLX(t, srv),
			TotalMemoryBytes:      24 << 30,
			MemoryGuardGB:         15,
			HotCacheMaxSize:       "1GB",
			PagedSSDCacheMaxSize:  "32GB",
			MaxConcurrentRequests: 2,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := backend.Start(context.Background(), nil); err != nil {
			t.Fatalf("backend.Start: %v", err)
		}
		waitArgs("--memory-guard-gb 15")
		t.Cleanup(func() {
			stopCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = backend.Stop(stopCtx)
		})

		lib := New(Options{
			StateDirectory:    stateDir,
			Backends:          []LocalModelBackend{backend},
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
		})
		t.Cleanup(lib.Close)
		lib.Refresh(context.Background())

		var modelA, modelB string
		for _, m := range lib.Snapshot().Models {
			if strings.Contains(m.ID, "model-a") {
				modelA = m.ID
			} else {
				modelB = m.ID
			}
		}

		handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
			StateDir: stateDir,
			Library:  lib,
		})

		recACh := make(chan *httptest.ResponseRecorder, 1)
		go func() {
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(
				http.MethodPut,
				"/v1/local-models/presets",
				strings.NewReader(`{"model_id":"`+modelA+`","apply_now":true,"preset":{"memory_guard_gb":18,"max_tokens":2222}}`),
			))
			recACh <- rec
		}()

		select {
		case <-loadAEntered:
		case <-time.After(5 * time.Second):
			close(releaseLoadACh)
			t.Fatal("timed out waiting for A to enter LoadModel")
		}
		waitArgs("--memory-guard-gb 18")

		// While A is inside LoadModel (after applyExplicitPresetBeforeBackendLoad
		// succeeded), B loads 9 GB via ordinary Act(ActionLoad).
		recDefB := httptest.NewRecorder()
		handler.ServeHTTP(recDefB, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelB+`","apply_now":false,"preset":{"memory_guard_gb":9}}`),
		))
		if recDefB.Code != http.StatusOK {
			close(releaseLoadACh)
			t.Fatalf("deferred PUT B failed: %d %s", recDefB.Code, recDefB.Body.String())
		}
		if refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: modelB}, time.Now().Add(10*time.Second)); !answered || refusal != nil {
			close(releaseLoadACh)
			t.Fatalf("Act(ActionLoad, B) failed: answered=%v refusal=%+v", answered, refusal)
		}
		waitArgs("--memory-guard-gb 9")

		// Release A's LoadModel -> MUST fail with HTTP 500 and 0 /v1/models fallback POSTs!
		close(releaseLoadACh)
		recA := <-recACh
		if recA.Code != http.StatusInternalServerError {
			t.Fatalf("expected HTTP 500 for stale A PUT after B took over, got %d %s", recA.Code, recA.Body.String())
		}
		if got := aV1Loads.Load(); got != 0 {
			t.Fatalf("stale A LoadModel still sent %d /v1 fallback /load POST(s), want 0", got)
		}
		if savedA, ok, err := lib.PresetStore().Get(modelA); err != nil || ok {
			t.Fatalf("rejected A preset was not rolled back on disk: ok=%v err=%v saved=%+v", ok, err, savedA)
		}
		if rtA, okA := lib.PresetForRuntimeModel(modelA); okA && !rtA.IsEmpty() {
			t.Fatalf("rejected A preset polluted frozen runtime session: rtA=%+v", rtA)
		}
		if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 9 {
			t.Fatalf("B's shared oMLX guard clobbered: got %d, want 9", got)
		}
		if owner := backend.TuningOwnerModel(); owner != modelB {
			t.Fatalf("B's owner clobbered: got %q, want %q", owner, modelB)
		}
		if ov := backend.SnapshotModelGuardOverride(); ov == nil || ov.MemoryGuardGB == nil || *ov.MemoryGuardGB != 9 {
			t.Fatalf("B's guard override clobbered: got %+v, want 9 GB", ov)
		}
		lines := readArgs()
		wantSeq := []string{"--memory-guard-gb 15", "--memory-guard-gb 18", "--memory-guard-gb 9"}
		if len(lines) != len(wantSeq) {
			t.Fatalf("unexpected launch count %d (%q), want %d (%v)", len(lines), lines, len(wantSeq), wantSeq)
		}
		for i, want := range wantSeq {
			if !strings.Contains(lines[i], want) {
				t.Fatalf("launch[%d]=%q missing %q", i, lines[i], want)
			}
		}
	})

	// Subtest 3: Mid-HTTP /load takeover WITHOUT process restart (equal-guard
	// ownership transfer to B advancing tuningEpoch while A's /load returns HTTP
	// 200 OK). Post-load epoch verification MUST still reject A (HTTP 500),
	// keep A's session clean, and preserve owner B.
	t.Run("full_http_immediate_put_b_takes_over_during_load_returning_200", func(t *testing.T) {
		stateDir := t.TempDir()
		var (
			bLoaded      atomic.Bool
			loadAEntered = make(chan struct{}, 2)
			releaseLoadA = make(chan struct{})
		)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == "/health":
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			case r.URL.Path == "/v1/models":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"data":[{"id":"model-a-8b"},{"id":"model-b-8b"}]}`))
			case r.URL.Path == "/admin/api/models":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"models": []map[string]any{
						{"id": "model-a-8b", "loaded": true, "context_length": 32768},
						{"id": "model-b-8b", "loaded": bLoaded.Load(), "context_length": 32768},
					},
				})
			case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
				if strings.Contains(r.URL.Path, "model-a-8b") {
					select {
					case loadAEntered <- struct{}{}:
					default:
					}
					<-releaseLoadA
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte(`{"ok":true}`))
					return
				}
				if strings.Contains(r.URL.Path, "model-b-8b") {
					bLoaded.Store(true)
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
			t.Fatal(err)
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

		var modelA, modelB string
		for _, m := range lib.Snapshot().Models {
			if strings.Contains(m.ID, "model-a") {
				modelA = m.ID
			} else {
				modelB = m.ID
			}
		}

		handler := NewModelPresetsHTTPHandler(ModelPresetsHTTPOptions{
			StateDir: stateDir,
			Library:  lib,
		})

		recACh := make(chan *httptest.ResponseRecorder, 1)
		go func() {
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(
				http.MethodPut,
				"/v1/local-models/presets",
				strings.NewReader(`{"model_id":"`+modelA+`","apply_now":true,"preset":{"memory_guard_gb":18,"max_tokens":2222}}`),
			))
			recACh <- rec
		}()

		select {
		case <-loadAEntered:
		case <-time.After(5 * time.Second):
			close(releaseLoadA)
			t.Fatal("timed out waiting for A to enter /load")
		}

		// B loads with 9 GB via Act(ActionLoad, B) while A's /load is paused.
		recDefB := httptest.NewRecorder()
		handler.ServeHTTP(recDefB, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelB+`","apply_now":false,"preset":{"memory_guard_gb":9}}`),
		))
		if recDefB.Code != http.StatusOK {
			close(releaseLoadA)
			t.Fatalf("deferred PUT B failed: %d %s", recDefB.Code, recDefB.Body.String())
		}
		if refusal, answered := lib.Act(context.Background(), Action{Name: ActionLoad, Model: modelB}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
			close(releaseLoadA)
			t.Fatalf("Act(ActionLoad, B) failed: answered=%v refusal=%+v", answered, refusal)
		}

		// Even when server returns HTTP 200 OK for A's /load, A MUST fail
		// because B took ownership of the shared backend!
		close(releaseLoadA)
		recA := <-recACh
		if recA.Code != http.StatusInternalServerError {
			t.Fatalf("expected HTTP 500 even when stale A /load returned 200, got %d %s", recA.Code, recA.Body.String())
		}
		if savedA, ok, err := lib.PresetStore().Get(modelA); err != nil || ok {
			t.Fatalf("rejected A preset remained on disk: ok=%v err=%v saved=%+v", ok, err, savedA)
		}
		if rtA, okA := lib.PresetForRuntimeModel(modelA); okA && !rtA.IsEmpty() {
			t.Fatalf("rejected A preset polluted frozen runtime session: rtA=%+v", rtA)
		}
		if got := backend.CurrentRestartTuning().MemoryGuardGB; got != 9 {
			t.Fatalf("B's 9 GB guard clobbered: got %d, want 9", got)
		}
		if owner := backend.TuningOwnerModel(); owner != modelB {
			t.Fatalf("B's owner clobbered: got %q, want %q", owner, modelB)
		}
		if ov := backend.SnapshotModelGuardOverride(); ov == nil || ov.MemoryGuardGB == nil || *ov.MemoryGuardGB != 9 {
			t.Fatalf("B's guard override clobbered: got %+v, want 9 GB", ov)
		}
	})
}
