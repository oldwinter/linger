package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

type fakePresetResetLibrary struct {
	fakeTunableLibrary
	store            *localmodels.ModelPresetStore
	runtimeToModelID map[string]string
	reloadErr        error
}

func (f *fakePresetResetLibrary) PresetStore() *localmodels.ModelPresetStore {
	return f.store
}

func (f *fakePresetResetLibrary) PresetForRuntimeModel(model string) (localmodels.ModelPreset, bool) {
	if f.store == nil {
		return localmodels.ModelPreset{}, false
	}
	lookup := model
	if f.runtimeToModelID != nil {
		if mapped, ok := f.runtimeToModelID[model]; ok {
			lookup = mapped
		}
	}
	p, ok, err := f.store.Get(lookup)
	if err != nil || !ok {
		return localmodels.ModelPreset{}, false
	}
	return p, true
}

func (f *fakePresetResetLibrary) ReloadAndWaitLoaded(_ context.Context, _ string, _ time.Duration) error {
	return f.reloadErr
}

func TestDaemonResetLocalModelDefaultsClearsPresetsAndRollsBackOnReloadError(t *testing.T) {
	stateDir := t.TempDir()
	store := localmodels.NewModelPresetStore(stateDir, nil)
	ctxLen := uint64(16384)
	temp := 0.4
	caps := localmodels.ResolveModelPresetCapabilities(localmodels.EngineOMLX, true, 24<<30, 65536, "qwen3-8b:4bit")
	if _, _, err := store.Set("qwen3-8b:4bit", localmodels.ModelPreset{
		ContextLength: &ctxLen,
		Temperature:   &temp,
	}, caps); err != nil {
		t.Fatalf("Set preset: %v", err)
	}

	// 1. Failing reload MUST roll back preset deletion (fail-closed).
	failingLib := &fakePresetResetLibrary{
		fakeTunableLibrary: fakeTunableLibrary{
			ttl:     15 * time.Minute,
			standby: "skip_when_standby",
		},
		store:     store,
		reloadErr: errors.New("simulated reload failure"),
	}
	d := &Daemon{
		localModels:          failingLib,
		defaultIdleUnloadTTL: 15 * time.Minute,
	}
	if _, err := d.ResetLocalModelDefaults(context.Background(), "qwen3-8b:4bit"); err == nil {
		t.Fatal("expected ResetLocalModelDefaults to fail when reload fails")
	}
	if _, exists, err := store.Get("qwen3-8b:4bit"); err != nil || !exists {
		t.Fatalf("expected saved preset to be preserved after failed reset reload, exists=%v err=%v", exists, err)
	}

	// 2. Successful reset clears the preset and reports it in RestoredKeys.
	failingLib.reloadErr = nil
	res, err := d.ResetLocalModelDefaults(context.Background(), "qwen3-8b:4bit")
	if err != nil {
		t.Fatalf("ResetLocalModelDefaults: %v", err)
	}
	if res.Noop || !slices.Contains(res.RestoredKeys, "local_models.model_presets") {
		t.Fatalf("expected local_models.model_presets in RestoredKeys and noop=false, got %+v", res)
	}
	if _, exists, err := store.Get("qwen3-8b:4bit"); err != nil || exists {
		t.Fatalf("expected preset to be cleared after successful reset, exists=%v err=%v", exists, err)
	}
}

type captureModelInvoker struct {
	lastReq provider.ModelInvokeRequest
}

func (c *captureModelInvoker) Invoke(_ context.Context, req provider.ModelInvokeRequest) provider.ModelInvokeResult {
	c.lastReq = req
	return provider.ModelInvokeResult{Outcome: provider.ModelInvokeCompleted, Text: "ok"}
}

func (c *captureModelInvoker) Close() {}

func TestDaemonModelInvokeAppliesSavedLocalPresetDefaults(t *testing.T) {
	stateDir := t.TempDir()
	store := localmodels.NewModelPresetStore(stateDir, nil)
	modelID := "qwen3-4b:Q4_K_M"
	piModel := "localmodels-lib-qwen3-4b/qwen3-4b"
	temp := 0.35
	maxTok := uint64(2048)
	caps := localmodels.ResolveModelPresetCapabilities("llama.cpp", true, 24<<30, 65536, modelID)
	if _, _, err := store.Set(modelID, localmodels.ModelPreset{
		Temperature: &temp,
		MaxTokens:   &maxTok,
	}, caps); err != nil {
		t.Fatalf("Set preset: %v", err)
	}

	invoker := &captureModelInvoker{}
	lib := &fakePresetResetLibrary{
		store:            store,
		runtimeToModelID: map[string]string{piModel: modelID},
	}
	d := &Daemon{
		localModels:  lib,
		modelInvoker: invoker,
	}

	// Omitted temperature/max_tokens inherit saved preset defaults.
	_ = d.invokeModelWithLease(
		context.Background(),
		nil,
		protocol.Command{RuntimeType: "pi"},
		modelInvokeRequest{Mode: provider.ModelInvokeText, Input: "hello", TimeoutMS: 5000},
		piModel,
		&modelInvoke{id: "inv-1"},
		func() {},
	)
	if invoker.lastReq.Temperature == nil || *invoker.lastReq.Temperature != 0.35 {
		t.Fatalf("expected preset temperature 0.35, got %v", invoker.lastReq.Temperature)
	}
	if invoker.lastReq.MaxTokens != 2048 {
		t.Fatalf("expected preset max_tokens 2048, got %d", invoker.lastReq.MaxTokens)
	}

	// Explicit request overrides take precedence over saved presets.
	explicitTemp := 1.1
	_ = d.invokeModelWithLease(
		context.Background(),
		nil,
		protocol.Command{RuntimeType: "pi"},
		modelInvokeRequest{
			Mode:        provider.ModelInvokeText,
			Input:       "hello",
			TimeoutMS:   5000,
			Temperature: &explicitTemp,
			MaxTokens:   512,
		},
		piModel,
		&modelInvoke{id: "inv-2"},
		func() {},
	)
	if invoker.lastReq.Temperature == nil || *invoker.lastReq.Temperature != 1.1 {
		t.Fatalf("expected explicit temperature 1.1, got %v", invoker.lastReq.Temperature)
	}
	if invoker.lastReq.MaxTokens != 512 {
		t.Fatalf("expected explicit max_tokens 512, got %d", invoker.lastReq.MaxTokens)
	}
}

func TestGlobalImmediateDeletePresetsClearsFrozenSessionAndRevertsInferenceToDefaults(t *testing.T) {
	// Regression for P1-7: DELETE /v1/local-models/presets?apply_now=true
	// (global immediate delete) must have a single transaction owner so frozen
	// active presets (0.85 / 2000) are cleared, the loaded model reloads, and
	// subsequent inference immediately returns to default temperature/max_tokens;
	// on reload failure, both disk and frozen presets roll back atomically.
	stateDir := t.TempDir()
	var failLoad atomic.Bool
	var loadCalls atomic.Int32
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
			loadCalls.Add(1)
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

	backend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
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
	lib := localmodels.New(localmodels.Options{
		StateDirectory:    stateDir,
		Backends:          []localmodels.LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	snap := lib.Snapshot()
	if snap == nil || len(snap.Models) == 0 {
		t.Fatal("expected discovered oMLX model in snapshot")
	}
	modelID := snap.Models[0].ID
	piModel := snap.Models[0].PiModel

	invoker := &captureModelInvoker{}
	d := &Daemon{
		localModels:          lib,
		modelInvoker:         invoker,
		defaultIdleUnloadTTL: 15 * time.Minute,
	}
	handler := localmodels.NewModelPresetsHTTPHandler(localmodels.ModelPresetsHTTPOptions{
		StateDir:        stateDir,
		Library:         lib,
		OnResetDefaults: d.ResetLocalModelDefaults,
	})

	// 1. Apply preset 0.85 / 2000 immediately so it is both on disk and frozen.
	recPut := httptest.NewRecorder()
	handler.ServeHTTP(recPut, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(`{"model_id":"`+modelID+`","engine":"omlx","apply_now":true,"preset":{"temperature":0.85,"max_tokens":2000}}`),
	))
	if recPut.Code != http.StatusOK {
		t.Fatalf("PUT preset 0.85/2000 failed: %d %s", recPut.Code, recPut.Body.String())
	}

	// Confirm inference currently uses 0.85 / 2000.
	_ = d.invokeModelWithLease(
		context.Background(),
		nil,
		protocol.Command{RuntimeType: "pi"},
		modelInvokeRequest{Mode: provider.ModelInvokeText, Input: "hello", TimeoutMS: 5000},
		piModel,
		&modelInvoke{id: "inv-before-global-del"},
		func() {},
	)
	if invoker.lastReq.Temperature == nil || *invoker.lastReq.Temperature != 0.85 || invoker.lastReq.MaxTokens != 2000 {
		t.Fatalf("expected active preset 0.85/2000 before global delete, got temp=%v max=%d", invoker.lastReq.Temperature, invoker.lastReq.MaxTokens)
	}

	// 2. Failing reload during global DELETE ?apply_now=true rolls back both disk and frozen session.
	failLoad.Store(true)
	recFail := httptest.NewRecorder()
	handler.ServeHTTP(recFail, httptest.NewRequest(
		http.MethodDelete,
		"/v1/local-models/presets?apply_now=true",
		nil,
	))
	if recFail.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 when global DELETE reload fails, got %d %s", recFail.Code, recFail.Body.String())
	}
	if _, exists, err := lib.PresetStore().Get(modelID); err != nil || !exists {
		t.Fatalf("expected disk preset preserved on failed global DELETE, exists=%v err=%v", exists, err)
	}
	if active, ok := lib.PresetForRuntimeModel(piModel); !ok || active.Temperature == nil || *active.Temperature != 0.85 || active.MaxTokens == nil || *active.MaxTokens != 2000 {
		t.Fatalf("expected frozen preset preserved on failed global DELETE, got ok=%v active=%+v", ok, active)
	}

	// 3. Succeeding global DELETE ?apply_now=true clears disk + frozen session and reloads.
	failLoad.Store(false)
	loadsBefore := loadCalls.Load()
	recDel := httptest.NewRecorder()
	handler.ServeHTTP(recDel, httptest.NewRequest(
		http.MethodDelete,
		"/v1/local-models/presets?apply_now=true",
		nil,
	))
	if recDel.Code != http.StatusOK {
		t.Fatalf("global DELETE ?apply_now=true failed: %d %s", recDel.Code, recDel.Body.String())
	}
	var delEnv struct {
		OK   bool                                  `json:"ok"`
		Data localmodels.ModelPresetDeleteResponse `json:"data"`
	}
	if err := json.Unmarshal(recDel.Body.Bytes(), &delEnv); err != nil || !delEnv.OK {
		t.Fatalf("decode global DELETE response: %v", err)
	}
	if !delEnv.Data.Deleted || delEnv.Data.AppliedMode != "reloaded" || loadCalls.Load() <= loadsBefore {
		t.Fatalf("expected global DELETE to report deleted=true applied_mode=reloaded and trigger reload, got %+v (loads %d->%d)", delEnv.Data, loadsBefore, loadCalls.Load())
	}
	if active, ok := lib.PresetForRuntimeModel(piModel); ok {
		t.Fatalf("stale frozen preset survived global DELETE ?apply_now=true: %+v", active)
	}

	// Immediate inference must now use clean defaults (nil temperature, 0 max_tokens).
	_ = d.invokeModelWithLease(
		context.Background(),
		nil,
		protocol.Command{RuntimeType: "pi"},
		modelInvokeRequest{Mode: provider.ModelInvokeText, Input: "hello again", TimeoutMS: 5000},
		piModel,
		&modelInvoke{id: "inv-after-global-del"},
		func() {},
	)
	if invoker.lastReq.Temperature != nil || invoker.lastReq.MaxTokens != 0 {
		t.Fatalf("inference still used stale preset after global DELETE ?apply_now=true: temp=%v max=%d", invoker.lastReq.Temperature, invoker.lastReq.MaxTokens)
	}
}

func TestR3P2_1_GlobalImmediateDeleteFailureCompensatesGlobalOMLXMaxContextAndKnobs(t *testing.T) {
	stateDir := t.TempDir()
	var failModelB atomic.Bool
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
			if failModelB.Load() && strings.Contains(r.URL.Path, "model-b-8b") {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"error":"simulated model-b reload failure"}`))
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

	backend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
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
	lib := localmodels.New(localmodels.Options{
		StateDirectory:    stateDir,
		Backends:          []localmodels.LocalModelBackend{backend},
		JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval:  20 * time.Millisecond,
		IdleSweepInterval: time.Hour,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	snap := lib.Snapshot()
	if snap == nil || len(snap.Models) != 2 {
		t.Fatalf("expected 2 models in snapshot, got %+v", snap)
	}

	d := &Daemon{
		localModels:          lib,
		defaultIdleUnloadTTL: 15 * time.Minute,
	}
	handler := localmodels.NewModelPresetsHTTPHandler(localmodels.ModelPresetsHTTPOptions{
		StateDir:        stateDir,
		Library:         lib,
		OnResetDefaults: d.ResetLocalModelDefaults,
	})

	// Apply 8192/1234 to both models.
	for _, m := range snap.Models {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+m.ID+`","apply_now":true,"preset":{"context_length":8192,"max_tokens":1234}}`),
		))
		if rec.Code != http.StatusOK {
			t.Fatalf("PUT %s failed: %d %s", m.ID, rec.Code, rec.Body.String())
		}
	}

	// Configure custom global knobs (MaxContextTokens=16384, ForegroundQuietMs=500, StandbyPolicy=wake_on_demand).
	backend.SetMaxContextTokens(16384)
	quietMs := uint64(500)
	lib.SetForegroundQuietMs(&quietMs)
	if err := lib.SetStandbyPolicy("wake_on_demand"); err != nil {
		t.Fatal(err)
	}

	// Trigger global immediate DELETE where A reloads cleanly and B fails 500.
	failModelB.Store(true)
	recDel := httptest.NewRecorder()
	handler.ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete, "/v1/local-models/presets?apply_now=true", nil))
	if recDel.Code != http.StatusInternalServerError {
		t.Fatalf("expected HTTP 500 when model B fails during global DELETE, got %d %s", recDel.Code, recDel.Body.String())
	}

	// Global runtime knobs MUST be compensated back to pre-reset values.
	if got := backend.MaxContextTokens(); got != 16384 {
		t.Fatalf("global oMLX MaxContextTokens lost after failed global DELETE: got %d, want 16384", got)
	}
	if q := lib.ForegroundQuietMs(); q == nil || *q != 500 {
		t.Fatalf("global ForegroundQuietMs lost after failed global DELETE: got %v, want 500", q)
	}
	if p := lib.StandbyPolicy(); p != "wake_on_demand" {
		t.Fatalf("global StandbyPolicy lost after failed global DELETE: got %q, want wake_on_demand", p)
	}
	// Disk presets, frozen presets, per-model contexts, and Pi models.json for BOTH models MUST be restored.
	for _, m := range snap.Models {
		saved, exists, err := lib.PresetStore().Get(m.ID)
		if err != nil || !exists || saved.MaxTokens == nil || *saved.MaxTokens != 1234 {
			t.Fatalf("disk preset for %s not restored: exists=%v err=%v saved=%+v", m.ID, exists, err, saved)
		}
		if ctxVal, ok := backend.ModelContextPreset(m.ID); !ok || ctxVal != 8192 {
			t.Fatalf("per-model oMLX context for %s not restored: ok=%v ctx=%d", m.ID, ok, ctxVal)
		}
	}
	modelsRaw, err := os.ReadFile(filepath.Join(localmodels.ManagedPiDir(stateDir), "models.json"))
	if err != nil {
		t.Fatal(err)
	}
	var modelsDoc struct {
		Providers map[string]struct {
			Models []struct {
				ContextWindow uint64 `json:"contextWindow"`
				MaxTokens     uint64 `json:"maxTokens"`
			} `json:"models"`
		} `json:"providers"`
	}
	if err := json.Unmarshal(modelsRaw, &modelsDoc); err != nil {
		t.Fatal(err)
	}
	for _, prov := range modelsDoc.Providers {
		for _, pm := range prov.Models {
			if pm.ContextWindow != 8192 || pm.MaxTokens != 1234 {
				t.Fatalf("Pi models.json not fully restored after partial global DELETE failure: %+v", pm)
			}
		}
	}
}

func TestR3P2_5_MaxTokensOnlyClampedConsistentlyAcrossGetEffectivePiAndDaemonInvoke(t *testing.T) {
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

	backend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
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
	lib := localmodels.New(localmodels.Options{
		StateDirectory:    stateDir,
		Backends:          []localmodels.LocalModelBackend{backend},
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

	invoker := &captureModelInvoker{}
	d := &Daemon{
		localModels:  lib,
		modelInvoker: invoker,
	}
	handler := localmodels.NewModelPresetsHTTPHandler(localmodels.ModelPresetsHTTPOptions{
		StateDir: stateDir,
		Library:  lib,
	})

	// Submit ONLY max_tokens=65536 (leaving context_length unset => 24 GiB auto safe 32768).
	recPut := httptest.NewRecorder()
	handler.ServeHTTP(recPut, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(`{"model_id":"`+modelID+`","apply_now":true,"preset":{"max_tokens":65536}}`),
	))
	if recPut.Code != http.StatusOK {
		t.Fatalf("PUT max_tokens=65536 failed: %d %s", recPut.Code, recPut.Body.String())
	}

	// 1. GET effective must report native bounds 131072, auto default 32768, and effective 32768/32768.
	recGet := httptest.NewRecorder()
	handler.ServeHTTP(recGet, httptest.NewRequest(http.MethodGet, "/v1/local-models/presets?model_id="+modelID, nil))
	if recGet.Code != http.StatusOK {
		t.Fatalf("GET preset failed: %d %s", recGet.Code, recGet.Body.String())
	}
	var env struct {
		OK   bool                        `json:"ok"`
		Data localmodels.ModelPresetView `json:"data"`
	}
	if err := json.Unmarshal(recGet.Body.Bytes(), &env); err != nil || !env.OK {
		t.Fatalf("decode GET: %v", err)
	}
	if env.Data.Capabilities.Bounds.ContextLengthMax != 131072 {
		t.Fatalf("expected native bounds context_length_max=131072, got %d", env.Data.Capabilities.Bounds.ContextLengthMax)
	}
	if env.Data.Effective.ContextLength == nil || *env.Data.Effective.ContextLength != 32768 {
		t.Fatalf("expected effective context_length=32768, got %v", env.Data.Effective.ContextLength)
	}
	if env.Data.Effective.MaxTokens == nil || *env.Data.Effective.MaxTokens != 32768 {
		t.Fatalf("expected effective max_tokens clamped to auto window 32768, got %v", env.Data.Effective.MaxTokens)
	}

	// 2. Pi models.json must write 32768 / 32768.
	modelsRaw, err := os.ReadFile(filepath.Join(localmodels.ManagedPiDir(stateDir), "models.json"))
	if err != nil {
		t.Fatal(err)
	}
	var modelsDoc struct {
		Providers map[string]struct {
			Models []struct {
				ContextWindow uint64 `json:"contextWindow"`
				MaxTokens     uint64 `json:"maxTokens"`
			} `json:"models"`
		} `json:"providers"`
	}
	if err := json.Unmarshal(modelsRaw, &modelsDoc); err != nil {
		t.Fatal(err)
	}
	for _, prov := range modelsDoc.Providers {
		for _, pm := range prov.Models {
			if pm.ContextWindow != 32768 || pm.MaxTokens != 32768 {
				t.Fatalf("expected Pi models.json 32768/32768, got %d/%d", pm.ContextWindow, pm.MaxTokens)
			}
		}
	}

	// 3. Daemon inference request must clamp MaxTokens to 32768 (never 65536).
	_ = d.invokeModelWithLease(
		context.Background(),
		nil,
		protocol.Command{RuntimeType: "pi"},
		modelInvokeRequest{Mode: provider.ModelInvokeText, Input: "hello", TimeoutMS: 5000},
		piModel,
		&modelInvoke{id: "inv-p2-5"},
		func() {},
	)
	if invoker.lastReq.MaxTokens != 32768 {
		t.Fatalf("expected Daemon invoke MaxTokens clamped to 32768, got %d", invoker.lastReq.MaxTokens)
	}
}
