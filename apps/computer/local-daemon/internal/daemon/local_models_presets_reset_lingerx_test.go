package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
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
