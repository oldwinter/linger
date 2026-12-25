package daemon

import (
	"context"
	"errors"
	"slices"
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
