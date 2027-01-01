package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	lh "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localhealth"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	healthdb "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/sqlitedb"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	pinative "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

type daemonFakeOMLXRoundTripFunc func(*http.Request) (*http.Response, error)

func (f daemonFakeOMLXRoundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func writeExecutableFromChild(path, body string) error {
	if runtime.GOOS == "windows" {
		return os.WriteFile(path, []byte(body), 0o700)
	}
	cmd := exec.Command("/bin/sh", "-c", `cat > "$1" && chmod 0700 "$1"`, "--", path)
	cmd.Stdin = strings.NewReader(body)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("write executable %s: %w (%s)", path, err, out)
	}
	return nil
}

func daemonFreeLoopbackPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen free loopback port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port
}

func daemonForwardingHTTPClientForFakeOMLX(t *testing.T, srv *httptest.Server) *http.Client {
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
		Transport: daemonFakeOMLXRoundTripFunc(func(r *http.Request) (*http.Response, error) {
			cloned := r.Clone(r.Context())
			cloned.URL.Scheme = target.Scheme
			cloned.URL.Host = target.Host
			cloned.Host = target.Host
			return base.RoundTrip(cloned)
		}),
	}
}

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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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

func TestR4P1_4_TargetedResetBFailureNeverOverwritesModelA(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	loadBEntered := make(chan struct{}, 2)
	releaseLoadB := make(chan struct{})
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

	var modelA, modelB string
	for _, m := range lib.Snapshot().Models {
		if strings.Contains(m.ID, "model-a") {
			modelA = m.ID
		} else {
			modelB = m.ID
		}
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

	// Seed A and B with 8192/1234 via real HTTP PUT.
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

	// Start targeted ResetLocalModelDefaults(ctx, modelB), blocked on B's /load.
	failModelB.Store(true)
	resetErrCh := make(chan error, 1)
	go func() {
		_, rErr := d.ResetLocalModelDefaults(context.Background(), modelB)
		resetErrCh <- rErr
	}()
	select {
	case <-loadBEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for targeted reset B to enter /load")
	}

	// Concurrently issue immediate PUT 4096/3333 for model A; single-writer
	// serialization queues A until B finishes rolling back, then A commits cleanly.
	recACh := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelA+`","apply_now":true,"preset":{"context_length":4096,"max_tokens":3333}}`),
		))
		recACh <- rec
	}()

	select {
	case recA := <-recACh:
		close(releaseLoadB)
		t.Fatalf("model A immediate PUT bypassed in-flight targeted reset B: %d %s", recA.Code, recA.Body.String())
	case <-time.After(80 * time.Millisecond):
	}

	close(releaseLoadB)
	if rErr := <-resetErrCh; rErr == nil {
		t.Fatal("expected targeted reset B to return error")
	}
	recA := <-recACh
	if recA.Code != http.StatusOK {
		t.Fatalf("expected model A PUT 4096/3333 to succeed, got %d %s", recA.Code, recA.Body.String())
	}

	// Verify A retained 4096/3333 across disk, active runtime, and oMLX context,
	// while B rolled back to 8192/1234.
	rtA, okA := lib.PresetForRuntimeModel(modelA)
	if !okA || rtA.ContextLength == nil || *rtA.ContextLength != 4096 || rtA.MaxTokens == nil || *rtA.MaxTokens != 3333 {
		t.Fatalf("model A runtime preset corrupted: ok=%v rt=%+v", okA, rtA)
	}
	if ctxA, ok := backend.ModelContextPreset(modelA); !ok || ctxA != 4096 {
		t.Fatalf("model A oMLX context corrupted: ok=%v ctx=%d", ok, ctxA)
	}
	rtB, okB := lib.PresetForRuntimeModel(modelB)
	if !okB || rtB.ContextLength == nil || *rtB.ContextLength != 8192 || rtB.MaxTokens == nil || *rtB.MaxTokens != 1234 {
		t.Fatalf("model B runtime preset not restored: ok=%v rt=%+v", okB, rtB)
	}
	if ctxB, ok := backend.ModelContextPreset(modelB); !ok || ctxB != 8192 {
		t.Fatalf("model B oMLX context not restored: ok=%v ctx=%d", ok, ctxB)
	}
}

func TestR4P1_5_StrictPiSyncRunsBeforeLocalHealthSQLiteCommitAndRollsBackOnCommitErr(t *testing.T) {
	t.Parallel()
	readPiMaxTokens := func(t *testing.T, stateDir string) []uint64 {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join(localmodels.ManagedPiDir(stateDir), "models.json"))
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
		var out []uint64
		for _, p := range doc.Providers {
			for _, m := range p.Models {
				out = append(out, m.MaxTokens)
			}
		}
		slices.Sort(out)
		return out
	}

	// Part A: Corrupt Pi tracker -> strict Pi sync fails BEFORE SQLite commits override deletion.
	t.Run("corrupt_pi_tracker_preserves_sqlite_overrides", func(t *testing.T) {
		stateDir := t.TempDir()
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
			default:
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"ok":true}`))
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

		d := &Daemon{
			computerID:           "comp-r4-p1-5a",
			localModels:          lib,
			defaultIdleUnloadTTL: 15 * time.Minute,
		}
		svc, err := lh.NewService(lh.ServiceOptions{
			DBPath:        filepath.Join(t.TempDir(), "lh.sqlite"),
			ComputerID:    d.computerID,
			KnobApplier:   &daemonHealthAdapter{daemon: d},
			DisableTicker: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = svc.Close() }()
		d.healthService = svc

		handler := localmodels.NewModelPresetsHTTPHandler(localmodels.ModelPresetsHTTPOptions{
			StateDir:        stateDir,
			Library:         lib,
			OnResetDefaults: d.ResetLocalModelDefaults,
		})
		for _, m := range lib.Snapshot().Models {
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, httptest.NewRequest(
				http.MethodPut,
				"/v1/local-models/presets",
				strings.NewReader(`{"model_id":"`+m.ID+`","apply_now":true,"preset":{"context_length":8192,"max_tokens":1234}}`),
			))
			if rec.Code != http.StatusOK {
				t.Fatalf("seed PUT %s failed: %d %s", m.ID, rec.Code, rec.Body.String())
			}
		}

		quiet := uint64(500)
		lib.SetForegroundQuietMs(&quiet)
		if _, err := svc.Store().SetOverride(lh.KnobForegroundQuietMs, "500", "snap-p1-5", true); err != nil {
			t.Fatal(err)
		}

		// Corrupt Pi preset tracker file.
		trackerPath := filepath.Join(localmodels.ManagedPiDir(stateDir), "preset-applied-max-tokens-lingerx.json")
		if err := os.WriteFile(trackerPath, []byte("{"), 0o600); err != nil {
			t.Fatal(err)
		}

		recDel := httptest.NewRecorder()
		handler.ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete, "/v1/local-models/presets?apply_now=true", nil))
		if recDel.Code != http.StatusInternalServerError {
			t.Fatalf("expected HTTP 500 on corrupt Pi tracker, got %d %s", recDel.Code, recDel.Body.String())
		}

		overrides, err := svc.Store().ListOverrides()
		if err != nil {
			t.Fatal(err)
		}
		if len(overrides) != 1 {
			t.Fatalf("LocalHealth SQLite override was prematurely committed/deleted before strict Pi sync: got %d overrides, want 1", len(overrides))
		}
		if q := lib.ForegroundQuietMs(); q == nil || *q != 500 {
			t.Fatalf("ForegroundQuietMs not restored to 500: got %v", q)
		}
		listDoc, err := lib.PresetStore().List()
		if err != nil || len(listDoc.Presets) != 2 {
			t.Fatalf("disk presets not restored after strict Pi failure: err=%v count=%d", err, len(listDoc.Presets))
		}
	})

	// Part B: Non-reload preset-affected branch (idle model) with corrupt Pi tracker still preserves SQLite override.
	t.Run("non_reload_branch_corrupt_pi_tracker_preserves_sqlite_overrides", func(t *testing.T) {
		stateDir := t.TempDir()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/models":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"data":[{"id":"idle-model-8b"}]}`))
			case "/admin/api/models":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"models": []map[string]any{{"id": "idle-model-8b", "loaded": false, "context_length": 32768}},
				})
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

		d := &Daemon{
			computerID:           "comp-r4-p1-5b",
			localModels:          lib,
			defaultIdleUnloadTTL: 15 * time.Minute,
		}
		svc, err := lh.NewService(lh.ServiceOptions{
			DBPath:        filepath.Join(t.TempDir(), "lh.sqlite"),
			ComputerID:    d.computerID,
			KnobApplier:   &daemonHealthAdapter{daemon: d},
			DisableTicker: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = svc.Close() }()
		d.healthService = svc

		handler := localmodels.NewModelPresetsHTTPHandler(localmodels.ModelPresetsHTTPOptions{
			StateDir:        stateDir,
			Library:         lib,
			OnResetDefaults: d.ResetLocalModelDefaults,
		})
		modelID := lib.Snapshot().Models[0].ID
		recPut := httptest.NewRecorder()
		handler.ServeHTTP(recPut, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelID+`","apply_now":false,"preset":{"max_tokens":1234}}`),
		))
		if recPut.Code != http.StatusOK {
			t.Fatalf("seed idle PUT failed: %d %s", recPut.Code, recPut.Body.String())
		}
		quiet := uint64(500)
		lib.SetForegroundQuietMs(&quiet)
		if _, err := svc.Store().SetOverride(lh.KnobForegroundQuietMs, "500", "snap-p1-5b", true); err != nil {
			t.Fatal(err)
		}
		piDir := localmodels.ManagedPiDir(stateDir)
		if err := os.MkdirAll(piDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(piDir, "preset-applied-max-tokens-lingerx.json"), []byte("{"), 0o600); err != nil {
			t.Fatal(err)
		}

		recDel := httptest.NewRecorder()
		handler.ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete, "/v1/local-models/presets?apply_now=true", nil))
		if recDel.Code != http.StatusInternalServerError {
			t.Fatalf("expected 500 on non-reload corrupt Pi tracker, got %d %s", recDel.Code, recDel.Body.String())
		}
		overrides, err := svc.Store().ListOverrides()
		if err != nil || len(overrides) != 1 {
			t.Fatalf("expected 1 SQLite override preserved on non-reload Pi error, err=%v count=%d", err, len(overrides))
		}
	})

	// Part C: Healthy Pi sync succeeds in VerifyBeforeCommit, then SQLite CommitLocalModelResetTx
	// fails on ownership drift -> rollbackPresetsOnErr reverts Pi models.json back to 1234!
	t.Run("sqlite_commit_failure_rolls_back_pi_and_presets", func(t *testing.T) {
		stateDir := t.TempDir()
		var mutateOverrideOnLoad func()
		var mutatedOnce sync.Once

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == "/v1/models":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"data":[{"id":"model-a-8b"}]}`))
			case r.URL.Path == "/admin/api/models":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"models": []map[string]any{{"id": "model-a-8b", "loaded": true, "context_length": 32768}},
				})
			case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
				if mutateOverrideOnLoad != nil {
					mutatedOnce.Do(mutateOverrideOnLoad)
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

		d := &Daemon{
			computerID:           "comp-r4-p1-5c",
			localModels:          lib,
			defaultIdleUnloadTTL: 15 * time.Minute,
		}
		svc, err := lh.NewService(lh.ServiceOptions{
			DBPath:        filepath.Join(t.TempDir(), "lh.sqlite"),
			ComputerID:    d.computerID,
			KnobApplier:   &daemonHealthAdapter{daemon: d},
			DisableTicker: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = svc.Close() }()
		d.healthService = svc

		handler := localmodels.NewModelPresetsHTTPHandler(localmodels.ModelPresetsHTTPOptions{
			StateDir:        stateDir,
			Library:         lib,
			OnResetDefaults: d.ResetLocalModelDefaults,
		})
		modelID := lib.Snapshot().Models[0].ID
		recPut := httptest.NewRecorder()
		handler.ServeHTTP(recPut, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelID+`","apply_now":true,"preset":{"context_length":8192,"max_tokens":1234}}`),
		))
		if recPut.Code != http.StatusOK {
			t.Fatalf("seed PUT failed: %d %s", recPut.Code, recPut.Body.String())
		}

		quiet := uint64(500)
		lib.SetForegroundQuietMs(&quiet)
		if _, err := svc.Store().SetOverride(lh.KnobForegroundQuietMs, "500", "snap-orig", true); err != nil {
			t.Fatal(err)
		}
		// Simulate external override drift during reload so CommitLocalModelResetTx fails AFTER VerifyBeforeCommit synced Pi!
		mutateOverrideOnLoad = func() {
			_, _ = svc.Store().SetOverride(lh.KnobForegroundQuietMs, "700", "snap-drifted", true)
		}

		recDel := httptest.NewRecorder()
		handler.ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete, "/v1/local-models/presets?apply_now=true", nil))
		if recDel.Code != http.StatusInternalServerError {
			t.Fatalf("expected 500 when SQLite commit fails on override drift, got %d %s", recDel.Code, recDel.Body.String())
		}

		// Pi models.json MUST be rolled back to 1234 and disk preset restored!
		gotPi := readPiMaxTokens(t, stateDir)
		if len(gotPi) != 1 || gotPi[0] != 1234 {
			t.Fatalf("Pi models.json not rolled back after SQLite commit failure: got %v, want [1234]", gotPi)
		}
		if saved, exists, err := lib.PresetStore().Get(modelID); err != nil || !exists || saved.MaxTokens == nil || *saved.MaxTokens != 1234 {
			t.Fatalf("disk preset not restored after SQLite commit failure: exists=%v err=%v saved=%+v", exists, err, saved)
		}
	})
}

func TestR4P1_8_GlobalResetSuccessPreservesPostReloadDeferredFreezeOnModelA(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	var loadsA atomic.Int32
	var blockB atomic.Bool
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
			} else if blockB.Load() && strings.Contains(r.URL.Path, "model-b-8b") {
				select {
				case loadBEntered <- struct{}{}:
				default:
				}
				<-releaseLoadB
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

	var modelA, modelB string
	for _, m := range lib.Snapshot().Models {
		if strings.Contains(m.ID, "model-a") {
			modelA = m.ID
		} else {
			modelB = m.ID
		}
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
	loadsA.Store(0)
	blockB.Store(true)

	// Start global immediate DELETE: A reloads to defaults, B blocks in /load.
	recDelCh := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/v1/local-models/presets?apply_now=true", nil))
		recDelCh <- rec
	}()
	select {
	case <-loadBEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for global reset to reach model B /load")
	}
	loadsAAfterAReload := loadsA.Load()
	if loadsAAfterAReload != 1 {
		close(releaseLoadB)
		t.Fatalf("expected model A to have completed 1 reload before B started, got %d", loadsAAfterAReload)
	}

	// While B is blocked, deferred PUT 3333 on model A succeeds.
	recDeferredA := httptest.NewRecorder()
	handler.ServeHTTP(recDeferredA, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(`{"model_id":"`+modelA+`","apply_now":false,"preset":{"max_tokens":3333}}`),
	))
	if recDeferredA.Code != http.StatusOK {
		close(releaseLoadB)
		t.Fatalf("deferred PUT 3333 on A failed: %d %s", recDeferredA.Code, recDeferredA.Body.String())
	}

	// Unblock B -> global reset succeeds 200!
	close(releaseLoadB)
	recDel := <-recDelCh
	if recDel.Code != http.StatusOK {
		t.Fatalf("global immediate DELETE failed: %d %s", recDel.Code, recDel.Body.String())
	}

	if loadsA.Load() != loadsAAfterAReload {
		t.Fatalf("model A unexpectedly reloaded again: %d vs %d", loadsA.Load(), loadsAAfterAReload)
	}
	// Model A MUST NOT leak 3333 into active runtime or Pi models.json!
	if rtA, okA := lib.PresetForRuntimeModel(modelA); okA {
		t.Fatalf("global reset wiped model A's post-reload freeze and leaked deferred preset 3333: %+v", rtA)
	}
	rawPi, err := os.ReadFile(filepath.Join(localmodels.ManagedPiDir(stateDir), "models.json"))
	if err != nil {
		t.Fatal(err)
	}
	var piDoc struct {
		Providers map[string]struct {
			Models []struct {
				ID        string `json:"id"`
				MaxTokens uint64 `json:"maxTokens"`
			} `json:"models"`
		} `json:"providers"`
	}
	if err := json.Unmarshal(rawPi, &piDoc); err != nil {
		t.Fatal(err)
	}
	for _, p := range piDoc.Providers {
		for _, m := range p.Models {
			if m.MaxTokens == 3333 {
				t.Fatalf("Pi models.json leaked post-reload deferred preset 3333 for %s", m.ID)
			}
		}
	}
	// Disk MUST still keep 3333 for A's next load.
	if savedA, ok, err := lib.PresetStore().Get(modelA); err != nil || !ok || savedA.MaxTokens == nil || *savedA.MaxTokens != 3333 {
		t.Fatalf("expected disk to keep 3333 for A next load, ok=%v err=%v saved=%+v", ok, err, savedA)
	}
}

func TestR4P2_2_PartialIdleTTLFanoutFailureRollsBackUpdatedModel(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	var mu sync.Mutex
	remoteTTL := map[string]int{
		"model-a-8b": 1800,
		"model-b-8b": 1800,
	}
	var settingsCalls int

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
		case r.Method == http.MethodPut && strings.Contains(r.URL.Path, "/settings"):
			var body struct {
				IdleTimeout *int `json:"idle_timeout"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			settingsCalls++
			callNum := settingsCalls
			target := "model-a-8b"
			if strings.Contains(r.URL.Path, "model-b-8b") {
				target = "model-b-8b"
			}
			if callNum == 2 {
				mu.Unlock()
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"error":"second model settings failed"}`))
				return
			}
			if body.IdleTimeout != nil {
				remoteTTL[target] = *body.IdleTimeout
			}
			mu.Unlock()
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
		IdleUnloadTTL:     30 * time.Minute,
	})
	t.Cleanup(lib.Close)
	lib.Refresh(context.Background())

	// No LocalHealth service configured; default TTL is 15m (900s), current is 30m (1800s).
	d := &Daemon{
		localModels:          lib,
		defaultIdleUnloadTTL: 15 * time.Minute,
	}
	handler := localmodels.NewModelPresetsHTTPHandler(localmodels.ModelPresetsHTTPOptions{
		StateDir:        stateDir,
		Library:         lib,
		OnResetDefaults: d.ResetLocalModelDefaults,
	})

	recDel := httptest.NewRecorder()
	handler.ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete, "/v1/local-models/presets?apply_now=true", nil))
	if recDel.Code != http.StatusInternalServerError {
		t.Fatalf("expected HTTP 500 on mid-loop TTL failure, got %d %s", recDel.Code, recDel.Body.String())
	}

	if got := lib.IdleUnloadTTL(); got != 30*time.Minute {
		t.Fatalf("Library TTL not restored to 30m: got %v", got)
	}
	mu.Lock()
	ttlA := remoteTTL["model-a-8b"]
	ttlB := remoteTTL["model-b-8b"]
	calls := settingsCalls
	mu.Unlock()
	if ttlA != 1800 || ttlB != 1800 {
		t.Fatalf("partial TTL fan-out did not roll back already-updated model: A=%d B=%d (want 1800/1800)", ttlA, ttlB)
	}
	if calls != 3 {
		t.Fatalf("expected 3 /settings calls (A=900, B=900 fail, A=1800 rollback), got %d", calls)
	}
}

func TestR4P2_3_FailedGlobalResetCompensatesPerModelMaxConcurrencyOverride(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	var failModelA atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"model-a-8b"}]}`))
		case r.URL.Path == "/admin/api/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{{"id": "model-a-8b", "loaded": true, "context_length": 32768}},
			})
		case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
			if failModelA.Load() {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"error":"model-a load failed"}`))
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

	modelA := lib.Snapshot().Models[0].ID
	d := &Daemon{
		computerID:           "comp-r4-p2-3",
		localModels:          lib,
		defaultIdleUnloadTTL: 15 * time.Minute,
	}
	svc, err := lh.NewService(lh.ServiceOptions{
		DBPath:        filepath.Join(t.TempDir(), "lh.sqlite"),
		ComputerID:    d.computerID,
		KnobApplier:   &daemonHealthAdapter{daemon: d},
		DisableTicker: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()
	d.healthService = svc

	handler := localmodels.NewModelPresetsHTTPHandler(localmodels.ModelPresetsHTTPOptions{
		StateDir:        stateDir,
		Library:         lib,
		OnResetDefaults: d.ResetLocalModelDefaults,
	})
	recPut := httptest.NewRecorder()
	handler.ServeHTTP(recPut, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(`{"model_id":"`+modelA+`","apply_now":true,"preset":{"context_length":8192,"max_tokens":1234}}`),
	))
	if recPut.Code != http.StatusOK {
		t.Fatalf("seed PUT failed: %d %s", recPut.Code, recPut.Body.String())
	}

	// Set MaxConcurrencyOverride=1 and persist the matching LocalHealth override.
	lib.SetMaxConcurrencyOverride(modelA, 1)
	if _, err := svc.Store().SetOverride(lh.KnobMaxConcurrencyPrefix+modelA, "1", "snap-conc", true); err != nil {
		t.Fatal(err)
	}

	failModelA.Store(true)
	recDel := httptest.NewRecorder()
	handler.ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete, "/v1/local-models/presets?apply_now=true", nil))
	if recDel.Code != http.StatusInternalServerError {
		t.Fatalf("expected HTTP 500 on failed global reset, got %d %s", recDel.Code, recDel.Body.String())
	}

	overrides, err := svc.Store().ListOverrides()
	if err != nil || len(overrides) != 1 {
		t.Fatalf("expected 1 SQLite override preserved, err=%v count=%d", err, len(overrides))
	}
	if limit, ok := lib.MaxConcurrencyOverride(modelA); !ok || limit != 1 {
		t.Fatalf("MaxConcurrencyOverride lost after failed global reset: got (%d, %v), want (1, true)", limit, ok)
	}
}

func TestR4P2_7_DaemonResetLocalModelDefaultsRespectsCallerContextCancellationWhileQueued(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	loadBEntered := make(chan struct{}, 2)
	releaseLoadB := make(chan struct{})
	var blockB atomic.Bool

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
			if blockB.Load() && strings.Contains(r.URL.Path, "model-b-8b") {
				select {
				case loadBEntered <- struct{}{}:
				default:
				}
				<-releaseLoadB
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

	d := &Daemon{
		localModels:          lib,
		defaultIdleUnloadTTL: 15 * time.Minute,
	}
	handler := localmodels.NewModelPresetsHTTPHandler(localmodels.ModelPresetsHTTPOptions{
		StateDir:        stateDir,
		Library:         lib,
		OnResetDefaults: d.ResetLocalModelDefaults,
	})
	for _, m := range lib.Snapshot().Models {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+m.ID+`","apply_now":true,"preset":{"max_tokens":1234}}`),
		))
		if rec.Code != http.StatusOK {
			t.Fatalf("seed PUT %s failed: %d %s", m.ID, rec.Code, rec.Body.String())
		}
	}

	blockB.Store(true)
	firstDone := make(chan error, 1)
	go func() {
		_, rErr := d.ResetLocalModelDefaults(context.Background(), "")
		firstDone <- rErr
	}()
	select {
	case <-loadBEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for first global reset to block in model B /load")
	}

	// Second call with a 20 ms deadline MUST return promptly while the first call is still blocked.
	shortCtx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, secondErr := d.ResetLocalModelDefaults(shortCtx, "")
	elapsed := time.Since(start)
	if !errors.Is(secondErr, context.DeadlineExceeded) {
		close(releaseLoadB)
		t.Fatalf("expected context.DeadlineExceeded from second ResetLocalModelDefaults, got %v", secondErr)
	}
	if elapsed > 200*time.Millisecond {
		close(releaseLoadB)
		t.Fatalf("second ResetLocalModelDefaults blocked past deadline instead of returning promptly: %v", elapsed)
	}

	// Unblock first reset and confirm clean completion.
	close(releaseLoadB)
	if firstErr := <-firstDone; firstErr != nil {
		t.Fatalf("first ResetLocalModelDefaults failed after unblocking: %v", firstErr)
	}
}

func TestR5P1_1_GlobalResetFailurePreservesUntouchedModelADeferredFreeze(t *testing.T) {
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
		raw, err := os.ReadFile(filepath.Join(localmodels.ManagedPiDir(stateDir), "models.json"))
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
	d := &Daemon{
		localModels:          lib,
		defaultIdleUnloadTTL: 15 * time.Minute,
	}
	handler := localmodels.NewModelPresetsHTTPHandler(localmodels.ModelPresetsHTTPOptions{
		StateDir:        stateDir,
		Library:         lib,
		OnResetDefaults: d.ResetLocalModelDefaults,
	})

	// Seed ONLY model B with 8192/1234; leave model A without preset or freeze.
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

	// Deferred PUT 3333 on non-participating model A creates explicit nil freeze.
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

	// Let B fail -> global DELETE returns 500 and MUST NOT wipe A's nil freeze!
	close(releaseLoadB)
	recDel := <-recDelCh
	if recDel.Code != http.StatusInternalServerError {
		t.Fatalf("expected HTTP 500 on failed global reset, got %d %s", recDel.Code, recDel.Body.String())
	}
	if loadsA.Load() != 0 {
		t.Fatalf("expected 0 loads on untouched model A, got %d", loadsA.Load())
	}
	if frozenA, trackedA := lib.SnapshotLoadedPresetEntry(modelA); !trackedA || frozenA != nil {
		t.Fatalf("Daemon global reset rollback wiped A's nil freeze: tracked=%v preset=%+v", trackedA, frozenA)
	}
	if rtA, okA := lib.PresetForRuntimeModel(modelA); okA {
		t.Fatalf("deferred preset 3333 leaked into model A runtime: %+v", rtA)
	}
	piAfter := readPiMaxByModel()
	if piAfter["model-a-8b"] != initPiA || piAfter["model-b-8b"] != 1234 {
		t.Fatalf("unexpected Pi maxTokens after rollback: A=%d (want %d) B=%d (want 1234)", piAfter["model-a-8b"], initPiA, piAfter["model-b-8b"])
	}
	if savedA, ok, err := lib.PresetStore().Get(modelA); err != nil || !ok || savedA.MaxTokens == nil || *savedA.MaxTokens != 3333 {
		t.Fatalf("expected disk preset 3333 preserved for A, ok=%v err=%v saved=%+v", ok, err, savedA)
	}
	// Subsequent ordinary Refresh must keep A at default initPiA.
	lib.Refresh(context.Background())
	if rtA, okA := lib.PresetForRuntimeModel(modelA); okA {
		t.Fatalf("subsequent Refresh leaked A's 3333 into runtime: %+v", rtA)
	}
	if got := readPiMaxByModel()["model-a-8b"]; got != initPiA {
		t.Fatalf("subsequent Refresh leaked A's 3333 into Pi: got %d want %d", got, initPiA)
	}
}

func TestR5P1_3_GlobalContextOnlyOverrideWithNoPresetsRunsStrictPiSyncBeforeSQLiteCommit(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"model-a-8b"}]}`))
		case "/admin/api/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{{"id": "model-a-8b", "loaded": true, "context_length": 32768}},
			})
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

	// Set ONLY global oMLX context 8192 (ZERO per-model presets, ZERO reloads).
	backend.SetMaxContextTokens(8192)
	lib.Refresh(context.Background())

	readPiContext := func() uint64 {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join(localmodels.ManagedPiDir(stateDir), "models.json"))
		if err != nil {
			t.Fatal(err)
		}
		var doc struct {
			Providers map[string]struct {
				Models []struct {
					ContextWindow uint64 `json:"contextWindow"`
				} `json:"models"`
			} `json:"providers"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatal(err)
		}
		for _, p := range doc.Providers {
			if len(p.Models) > 0 {
				return p.Models[0].ContextWindow
			}
		}
		t.Fatal("missing Pi model entry")
		return 0
	}
	if got := readPiContext(); got != 8192 {
		t.Fatalf("expected initial Pi contextWindow=8192, got %d", got)
	}

	d := &Daemon{
		computerID:           "comp-r5-p1-3",
		localModels:          lib,
		localModelsStateDir:  stateDir,
		defaultIdleUnloadTTL: 15 * time.Minute,
	}
	svc, err := lh.NewService(lh.ServiceOptions{
		DBPath:        filepath.Join(t.TempDir(), "lh.sqlite"),
		ComputerID:    d.computerID,
		KnobApplier:   &daemonHealthAdapter{daemon: d},
		DisableTicker: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()
	d.healthService = svc

	if _, err := svc.Store().SetOverride(lh.KnobOMLXMaxContextTokens, "8192", "snap-global-ctx", true); err != nil {
		t.Fatal(err)
	}

	// Corrupt Pi preset tracker file so strict Pi sync fails.
	trackerPath := filepath.Join(localmodels.ManagedPiDir(stateDir), "preset-applied-max-tokens-lingerx.json")
	if err := os.WriteFile(trackerPath, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}

	handler := localmodels.NewModelPresetsHTTPHandler(localmodels.ModelPresetsHTTPOptions{
		StateDir:        stateDir,
		Library:         lib,
		OnResetDefaults: d.ResetLocalModelDefaults,
	})
	recDel := httptest.NewRecorder()
	handler.ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete, "/v1/local-models/presets?apply_now=true", nil))
	if recDel.Code != http.StatusInternalServerError {
		t.Fatalf("expected HTTP 500 when global-context-only reset hits corrupt Pi tracker, got %d %s", recDel.Code, recDel.Body.String())
	}

	overrides, err := svc.Store().ListOverrides()
	if err != nil || len(overrides) != 1 {
		t.Fatalf("SQLite override was deleted despite strict Pi sync failure: err=%v count=%d", err, len(overrides))
	}
	if got := backend.MaxContextTokens(); got != 8192 {
		t.Fatalf("global MaxContextTokens was not rolled back to 8192: got %d", got)
	}
	if snap := lib.Snapshot(); snap == nil || len(snap.Models) == 0 || snap.Models[0].ContextTokens != 8192 {
		t.Fatalf("runtime snapshot context window was not rolled back to 8192: %+v", snap)
	}
	if got := readPiContext(); got != 8192 {
		t.Fatalf("Pi contextWindow changed despite rollback: got %d want 8192", got)
	}
}

func TestR5P2_1_ModelSourceApplyLockDefersStrictPiSyncAndFailsClosedWithoutDroppingSQLite(t *testing.T) {
	t.Parallel()
	runSub := func(t *testing.T, corruptTracker bool) {
		stateDir := t.TempDir()
		var bLoaded atomic.Bool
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
						{"id": "model-b-8b", "loaded": bLoaded.Load(), "context_length": 32768},
					},
				})
			case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
				if strings.Contains(r.URL.Path, "model-b-8b") {
					select {
					case loadBEntered <- struct{}{}:
					default:
					}
					<-releaseLoadB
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

		// Wire ModelSource.WithPiSettingsSync identically to cmd/linger-computer-daemon/main.go.
		var activeSource atomic.Pointer[localmodels.ModelSource]
		lib := localmodels.New(localmodels.Options{
			StateDirectory:    stateDir,
			Backends:          []localmodels.LocalModelBackend{backend},
			JobDirectory:      filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval:  20 * time.Millisecond,
			IdleSweepInterval: time.Hour,
			WithPiSettingsSync: func(fn func()) {
				activeSource.Load().WithPiSettingsSync(fn)
			},
		})
		t.Cleanup(lib.Close)
		ms := localmodels.NewModelSource(localmodels.ModelSourceOptions{
			StateDirectory: stateDir,
			Library:        lib,
		})
		activeSource.Store(ms)
		lib.Refresh(context.Background())

		var modelA, modelB string
		for _, m := range lib.Snapshot().Models {
			if strings.Contains(m.ID, "model-a") {
				modelA = m.ID
			} else {
				modelB = m.ID
			}
		}

		d := &Daemon{
			computerID:           "comp-r5-p2-1",
			localModels:          lib,
			localModelsStateDir:  stateDir,
			defaultIdleUnloadTTL: 15 * time.Minute,
		}
		svc, err := lh.NewService(lh.ServiceOptions{
			DBPath:        filepath.Join(t.TempDir(), "lh.sqlite"),
			ComputerID:    d.computerID,
			KnobApplier:   &daemonHealthAdapter{daemon: d},
			DisableTicker: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = svc.Close() }()
		d.healthService = svc

		handler := localmodels.NewModelPresetsHTTPHandler(localmodels.ModelPresetsHTTPOptions{
			StateDir:        stateDir,
			Library:         lib,
			OnResetDefaults: d.ResetLocalModelDefaults,
		})
		recSeed := httptest.NewRecorder()
		handler.ServeHTTP(recSeed, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelA+`","apply_now":true,"preset":{"context_length":8192,"max_tokens":1234}}`),
		))
		if recSeed.Code != http.StatusOK {
			t.Fatalf("seed PUT A failed: %d %s", recSeed.Code, recSeed.Body.String())
		}

		quiet := uint64(500)
		lib.SetForegroundQuietMs(&quiet)
		if _, err := svc.Store().SetOverride(lh.KnobForegroundQuietMs, "500", "snap-p2-1", true); err != nil {
			t.Fatal(err)
		}

		if corruptTracker {
			trackerPath := filepath.Join(localmodels.ManagedPiDir(stateDir), "preset-applied-max-tokens-lingerx.json")
			if err := os.WriteFile(trackerPath, []byte("{"), 0o600); err != nil {
				t.Fatal(err)
			}
		}

		// Start real ModelSource.Apply(local, B), pausing inside B's load while settingsSyncMu write lock is held.
		applyDone := make(chan error, 1)
		go func() {
			_, applyErr := ms.Apply(context.Background(), localmodels.ModelSourceApply{
				Mode:         "local",
				Runtime:      "pi",
				LocalModelID: modelB,
			})
			applyDone <- applyErr
		}()
		select {
		case <-loadBEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for ModelSource.Apply to reach model B /load")
		}

		// While ModelSource.Apply holds settingsSyncMu, global immediate DELETE MUST fail closed
		// (NEVER returning 200 or committing SQLite deletion before Pi sync actually ran!).
		recDel := httptest.NewRecorder()
		handler.ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete, "/v1/local-models/presets?apply_now=true", nil))
		if recDel.Code != http.StatusInternalServerError {
			close(releaseLoadB)
			t.Fatalf("expected HTTP 500 when ModelSource.Apply deferred strict Pi sync (corrupt=%v), got %d %s", corruptTracker, recDel.Code, recDel.Body.String())
		}

		overrides, err := svc.Store().ListOverrides()
		if err != nil || len(overrides) != 1 {
			close(releaseLoadB)
			t.Fatalf("SQLite override prematurely dropped while strict Pi sync was deferred: err=%v count=%d", err, len(overrides))
		}
		if savedA, ok, err := lib.PresetStore().Get(modelA); err != nil || !ok || savedA.MaxTokens == nil || *savedA.MaxTokens != 1234 {
			close(releaseLoadB)
			t.Fatalf("A disk preset not rolled back: ok=%v err=%v saved=%+v", ok, err, savedA)
		}

		close(releaseLoadB)
		applyErr := <-applyDone
		if !corruptTracker && applyErr != nil {
			t.Fatalf("ModelSource.Apply failed unexpectedly in normal case: %v", applyErr)
		}
	}

	t.Run("normal", func(t *testing.T) { runSub(t, false) })
	t.Run("corrupt_tracker", func(t *testing.T) { runSub(t, true) })
}

func TestR5P2_2_TargetedResetBSucceedsDespiteConcurrentDeferredEditOnSameModelB(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	var pauseB atomic.Bool
	loadBEntered := make(chan struct{}, 2)
	releaseLoadB := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"model-b-8b"}]}`))
		case r.URL.Path == "/admin/api/models":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{{"id": "model-b-8b", "loaded": true, "context_length": 32768}},
			})
		case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
			if pauseB.Load() {
				select {
				case loadBEntered <- struct{}{}:
				default:
				}
				<-releaseLoadB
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

	modelB := lib.Snapshot().Models[0].ID
	readPiModel := func() (uint64, uint64) {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join(localmodels.ManagedPiDir(stateDir), "models.json"))
		if err != nil {
			t.Fatal(err)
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
			t.Fatal(err)
		}
		for _, p := range doc.Providers {
			if len(p.Models) > 0 {
				return p.Models[0].ContextWindow, p.Models[0].MaxTokens
			}
		}
		t.Fatal("missing Pi model entry")
		return 0, 0
	}
	initCtx, initMax := readPiModel()

	d := &Daemon{
		localModels:          lib,
		defaultIdleUnloadTTL: 15 * time.Minute,
	}
	handler := localmodels.NewModelPresetsHTTPHandler(localmodels.ModelPresetsHTTPOptions{
		StateDir:        stateDir,
		Library:         lib,
		OnResetDefaults: d.ResetLocalModelDefaults,
	})

	// Seed B with 8192/1234.
	recSeed := httptest.NewRecorder()
	handler.ServeHTTP(recSeed, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(`{"model_id":"`+modelB+`","apply_now":true,"preset":{"context_length":8192,"max_tokens":1234}}`),
	))
	if recSeed.Code != http.StatusOK {
		t.Fatalf("seed PUT B failed: %d %s", recSeed.Code, recSeed.Body.String())
	}

	pauseB.Store(true)
	resetErrCh := make(chan error, 1)
	go func() {
		_, rErr := d.ResetLocalModelDefaults(context.Background(), modelB)
		resetErrCh <- rErr
	}()
	select {
	case <-loadBEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for targeted reset B to pause in /load")
	}

	// Deferred PUT 3333 on the SAME model B while targeted reset is loading.
	recDefB := httptest.NewRecorder()
	handler.ServeHTTP(recDefB, httptest.NewRequest(
		http.MethodPut,
		"/v1/local-models/presets",
		strings.NewReader(`{"model_id":"`+modelB+`","apply_now":false,"preset":{"max_tokens":3333}}`),
	))
	if recDefB.Code != http.StatusOK {
		close(releaseLoadB)
		t.Fatalf("deferred PUT 3333 on B failed: %d %s", recDefB.Code, recDefB.Body.String())
	}

	// Release B's /load -> targeted reset MUST succeed cleanly (NOT CANCELLED)!
	close(releaseLoadB)
	if rErr := <-resetErrCh; rErr != nil {
		t.Fatalf("targeted ResetLocalModelDefaults(ctx, B) self-cancelled after concurrent deferred edit: %v", rErr)
	}

	// Active runtime & Pi MUST hold clean defaults; disk MUST retain 3333 for next load.
	if rtB, okB := lib.PresetForRuntimeModel(modelB); okB {
		t.Fatalf("expected clean defaults for active session B, got %+v", rtB)
	}
	gotCtx, gotMax := readPiModel()
	if gotCtx != initCtx || gotMax != initMax {
		t.Fatalf("Pi models.json mismatch after targeted reset B: got %d/%d, want %d/%d", gotCtx, gotMax, initCtx, initMax)
	}
	if savedB, ok, err := lib.PresetStore().Get(modelB); err != nil || !ok || savedB.MaxTokens == nil || *savedB.MaxTokens != 3333 {
		t.Fatalf("expected disk to retain deferred 3333 for next load, ok=%v err=%v saved=%+v", ok, err, savedB)
	}
	// Subsequent Refresh must continue keeping Pi at clean defaults.
	lib.Refresh(context.Background())
	gotCtx, gotMax = readPiModel()
	if gotCtx != initCtx || gotMax != initMax {
		t.Fatalf("ordinary Refresh leaked 3333 into Pi: got %d/%d, want %d/%d", gotCtx, gotMax, initCtx, initMax)
	}
}

func TestR5P2_3_FailedResetAndRealSQLiteCommitFailureRestorePiCompactionOverrideAndSettings(t *testing.T) {
	t.Parallel()
	readCompactionSettings := func(t *testing.T, stateDir, piKey string) (reserve, keep int, found bool) {
		t.Helper()
		settingsPath := filepath.Join(localmodels.ManagedPiDir(stateDir), "settings.json")
		raw, err := os.ReadFile(settingsPath)
		if err != nil {
			t.Fatalf("read settings.json: %v", err)
		}
		var doc struct {
			Compaction struct {
				ModelOverrides map[string]struct {
					ReserveTokens    int `json:"reserveTokens"`
					KeepRecentTokens int `json:"keepRecentTokens"`
				} `json:"modelOverrides"`
			} `json:"compaction"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("unmarshal settings.json: %v", err)
		}
		entry, ok := doc.Compaction.ModelOverrides[piKey]
		return entry.ReserveTokens, entry.KeepRecentTokens, ok
	}

	readPiMaxTokens := func(t *testing.T, stateDir string) uint64 {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join(localmodels.ManagedPiDir(stateDir), "models.json"))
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

	// Subtest 1 (TestFifthCompaction): Reload failure restores SQLite + memory + settings.json compaction override.
	t.Run("reload_failure", func(t *testing.T) {
		t.Cleanup(pinative.ClearAllPiCompactionTuningOverrides)
		stateDir := t.TempDir()
		var failLoad atomic.Bool

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == "/v1/models":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"data":[{"id":"model-a-8b"}]}`))
			case r.URL.Path == "/admin/api/models":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"models": []map[string]any{{"id": "model-a-8b", "loaded": true, "context_length": 32768}},
				})
			case r.Method == http.MethodPost && strings.Contains(r.URL.Path, "/load"):
				if failLoad.Load() {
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

		modelA := lib.Snapshot().Models[0].ID
		piKey := lib.Snapshot().Models[0].PiModel

		d := &Daemon{
			computerID:           "comp-r5-p2-3-reload",
			localModels:          lib,
			localModelsStateDir:  stateDir,
			defaultIdleUnloadTTL: 15 * time.Minute,
		}
		adapter := &daemonHealthAdapter{daemon: d}
		svc, err := lh.NewService(lh.ServiceOptions{
			DBPath:        filepath.Join(t.TempDir(), "lh.sqlite"),
			ComputerID:    d.computerID,
			KnobApplier:   adapter,
			DisableTicker: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = svc.Close() }()
		d.healthService = svc

		handler := localmodels.NewModelPresetsHTTPHandler(localmodels.ModelPresetsHTTPOptions{
			StateDir:        stateDir,
			Library:         lib,
			OnResetDefaults: d.ResetLocalModelDefaults,
		})
		recSeed := httptest.NewRecorder()
		handler.ServeHTTP(recSeed, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelA+`","apply_now":true,"preset":{"context_length":8192,"max_tokens":1234}}`),
		))
		if recSeed.Code != http.StatusOK {
			t.Fatalf("seed PUT failed: %d %s", recSeed.Code, recSeed.Body.String())
		}

		// Apply Pi compaction override (3333/1111) via real daemonHealthAdapter + SQLite.
		knobKey := lh.KnobPiCompactionPrefix + modelA
		if err := adapter.ApplyKnob(context.Background(), lh.MutationStep{
			KnobKey:    knobKey,
			TargetID:   modelA,
			AfterValue: "reserve=3333,keep=1111",
		}); err != nil {
			t.Fatalf("ApplyKnob pi_compaction: %v", err)
		}
		if _, err := svc.Store().SetOverride(knobKey, "reserve=3333,keep=1111", "snap-comp", true); err != nil {
			t.Fatal(err)
		}

		failLoad.Store(true)
		recDel := httptest.NewRecorder()
		handler.ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete, "/v1/local-models/presets?apply_now=true", nil))
		if recDel.Code != http.StatusInternalServerError {
			t.Fatalf("expected HTTP 500 on reload failure, got %d %s", recDel.Code, recDel.Body.String())
		}

		overrides, err := svc.Store().ListOverrides()
		if err != nil || len(overrides) != 1 {
			t.Fatalf("expected 1 SQLite override preserved, err=%v count=%d", err, len(overrides))
		}
		ov, ok := pinative.GetPiCompactionTuningOverride(piKey)
		if !ok || ov.ReserveTokens != 3333 || ov.KeepRecentTokens != 1111 {
			t.Fatalf("in-memory Pi compaction override lost after reload failure: ok=%v ov=%+v", ok, ov)
		}
		resTok, keepTok, found := readCompactionSettings(t, stateDir, piKey)
		if !found || resTok != 3333 || keepTok != 1111 {
			t.Fatalf("settings.json Pi compaction override lost after reload failure: found=%v reserve=%d keep=%d", found, resTok, keepTok)
		}
	})

	// Subtest 2 (TestFifthRealCommit): Reload and VerifyBeforeCommit succeed, then
	// real SQLite tx.Commit() fails via a deferred FK constraint triggered on DELETE ->
	// SQLite, disk presets, models.json, in-memory compaction, AND settings.json all revert!
	t.Run("real_sqlite_tx_commit_failure", func(t *testing.T) {
		t.Cleanup(pinative.ClearAllPiCompactionTuningOverrides)
		stateDir := t.TempDir()
		dbPath := filepath.Join(t.TempDir(), "lh.sqlite")

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == "/v1/models":
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"data":[{"id":"model-a-8b"}]}`))
			case r.URL.Path == "/admin/api/models":
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"models": []map[string]any{{"id": "model-a-8b", "loaded": true, "context_length": 32768}},
				})
			default:
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"ok":true}`))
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

		modelA := lib.Snapshot().Models[0].ID
		piKey := lib.Snapshot().Models[0].PiModel

		d := &Daemon{
			computerID:           "comp-r5-p2-3-commit",
			localModels:          lib,
			localModelsStateDir:  stateDir,
			defaultIdleUnloadTTL: 15 * time.Minute,
		}
		adapter := &daemonHealthAdapter{daemon: d}
		svc, err := lh.NewService(lh.ServiceOptions{
			DBPath:        dbPath,
			ComputerID:    d.computerID,
			KnobApplier:   adapter,
			DisableTicker: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = svc.Close() }()
		d.healthService = svc

		handler := localmodels.NewModelPresetsHTTPHandler(localmodels.ModelPresetsHTTPOptions{
			StateDir:        stateDir,
			Library:         lib,
			OnResetDefaults: d.ResetLocalModelDefaults,
		})
		recSeed := httptest.NewRecorder()
		handler.ServeHTTP(recSeed, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelA+`","apply_now":true,"preset":{"context_length":8192,"max_tokens":1234}}`),
		))
		if recSeed.Code != http.StatusOK {
			t.Fatalf("seed PUT failed: %d %s", recSeed.Code, recSeed.Body.String())
		}

		knobKey := lh.KnobPiCompactionPrefix + modelA
		if err := adapter.ApplyKnob(context.Background(), lh.MutationStep{
			KnobKey:    knobKey,
			TargetID:   modelA,
			AfterValue: "reserve=3333,keep=1111",
		}); err != nil {
			t.Fatalf("ApplyKnob pi_compaction: %v", err)
		}
		if _, err := svc.Store().SetOverride(knobKey, "reserve=3333,keep=1111", "snap-comp-commit", true); err != nil {
			t.Fatal(err)
		}

		// Install a deferred FK constraint + AFTER DELETE trigger on tuning_overrides so
		// DELETE succeeds inside the transaction and real tx.Commit() fails!
		rawDB, err := healthdb.Open(dbPath)
		if err != nil {
			t.Fatalf("open raw sqlite: %v", err)
		}
		if _, err := rawDB.Exec(`
			CREATE TABLE r5_commit_parent (id INTEGER PRIMARY KEY);
			CREATE TABLE r5_commit_child (pid INTEGER REFERENCES r5_commit_parent(id) DEFERRABLE INITIALLY DEFERRED);
			CREATE TRIGGER r5_fail_commit AFTER DELETE ON tuning_overrides BEGIN
				INSERT INTO r5_commit_child(pid) VALUES (999);
			END;
		`); err != nil {
			_ = rawDB.Close()
			t.Fatalf("install deferred FK commit trigger: %v", err)
		}
		_ = rawDB.Close()

		recDel := httptest.NewRecorder()
		handler.ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete, "/v1/local-models/presets?apply_now=true", nil))
		if recDel.Code != http.StatusInternalServerError || !strings.Contains(recDel.Body.String(), "commit local-model reset transaction") {
			t.Fatalf("expected HTTP 500 with commit local-model reset transaction error, got %d %s", recDel.Code, recDel.Body.String())
		}

		// Verify SQLite override preserved on BOTH existing store AND fresh store connection.
		if overrides, err := svc.Store().ListOverrides(); err != nil || len(overrides) != 1 {
			t.Fatalf("existing store missing preserved override after tx.Commit() failure: err=%v count=%d", err, len(overrides))
		}
		freshStore, err := lh.OpenStore(dbPath, nil)
		if err != nil {
			t.Fatalf("OpenStore(fresh): %v", err)
		}
		defer func() { _ = freshStore.Close() }()
		if overrides, err := freshStore.ListOverrides(); err != nil || len(overrides) != 1 {
			t.Fatalf("fresh store missing preserved override after tx.Commit() failure: err=%v count=%d", err, len(overrides))
		}

		// Verify disk preset, active runtime, Pi models.json, in-memory compaction, AND settings.json all rolled back!
		if savedA, ok, err := lib.PresetStore().Get(modelA); err != nil || !ok || savedA.MaxTokens == nil || *savedA.MaxTokens != 1234 {
			t.Fatalf("disk preset not rolled back after tx.Commit() failure: ok=%v err=%v saved=%+v", ok, err, savedA)
		}
		if rtA, okA := lib.PresetForRuntimeModel(modelA); !okA || rtA.MaxTokens == nil || *rtA.MaxTokens != 1234 {
			t.Fatalf("runtime preset not rolled back after tx.Commit() failure: ok=%v rt=%+v", okA, rtA)
		}
		if gotMax := readPiMaxTokens(t, stateDir); gotMax != 1234 {
			t.Fatalf("Pi models.json not rolled back after tx.Commit() failure: got %d want 1234", gotMax)
		}
		ov, ok := pinative.GetPiCompactionTuningOverride(piKey)
		if !ok || ov.ReserveTokens != 3333 || ov.KeepRecentTokens != 1111 {
			t.Fatalf("in-memory Pi compaction override lost after tx.Commit() failure: ok=%v ov=%+v", ok, ov)
		}
		resTok, keepTok, found := readCompactionSettings(t, stateDir, piKey)
		if !found || resTok != 3333 || keepTok != 1111 {
			t.Fatalf("settings.json Pi compaction override lost after tx.Commit() failure: found=%v reserve=%d keep=%d", found, resTok, keepTok)
		}
	})
}

type r6SyncPiHookLibrary struct {
	*localmodels.Library
	onSyncPi func()
}

func (w *r6SyncPiHookLibrary) SyncPiProfileStrict() error {
	if w.onSyncPi != nil {
		w.onSyncPi()
	}
	return w.Library.SyncPiProfileStrict()
}

func TestR6P1_1_DaemonGlobalResetRollbackDoesNotOverwriteUnloadedAndReloadedModelA(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	dbPath := filepath.Join(t.TempDir(), "health.sqlite")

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

	var modelA, modelB string
	for _, m := range lib.Snapshot().Models {
		if strings.Contains(m.ID, "model-a") {
			modelA = m.ID
		} else {
			modelB = m.ID
		}
	}

	d := &Daemon{
		computerID:           "comp-r6-p1-1",
		localModels:          lib,
		localModelsStateDir:  stateDir,
		defaultIdleUnloadTTL: 15 * time.Minute,
	}
	svc, err := lh.NewService(lh.ServiceOptions{
		DBPath:        dbPath,
		ComputerID:    d.computerID,
		KnobApplier:   &daemonHealthAdapter{daemon: d},
		DisableTicker: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = svc.Close() }()
	d.healthService = svc

	handler := localmodels.NewModelPresetsHTTPHandler(localmodels.ModelPresetsHTTPOptions{
		StateDir:        stateDir,
		Library:         lib,
		OnResetDefaults: d.ResetLocalModelDefaults,
	})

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
		t.Fatal("timed out waiting for B /load during Daemon global DELETE")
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
	if refusal, answered := lib.Act(context.Background(), localmodels.Action{Name: localmodels.ActionUnload, Model: modelA}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
		close(releaseBLoad)
		t.Fatalf("Act(ActionUnload, A) failed: answered=%v refusal=%+v", answered, refusal)
	}
	if refusal, answered := lib.Act(context.Background(), localmodels.Action{Name: localmodels.ActionLoad, Model: modelA}, time.Now().Add(5*time.Second)); !answered || refusal != nil {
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

	close(releaseBLoad)
	recDel := <-delCh
	if recDel.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 from failed Daemon global DELETE, got %d %s", recDel.Code, recDel.Body.String())
	}

	assertModelA("after Daemon global DELETE 500")
	lib.Refresh(context.Background())
	assertModelA("after trailing Refresh")

	if got := aLoads.Load(); got != 2 {
		t.Fatalf("expected exactly 2 A /load calls since reset started, got %d", got)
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

func TestR6P1_3_DaemonGlobalResetFailurePreservesNewerOwnerBProcessLimitsAcrossCancelAndCommitErr(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell placeholder binary test")
	}

	runCase := func(
		t *testing.T,
		seedAGuardGB int,
		seedAHot string,
		bGuardGB int,
		bHot string,
		customGlobalConc int,
		mode string, // "cancel" or "commit_err"
	) {
		t.Helper()
		stateDir := t.TempDir()
		dbPath := filepath.Join(t.TempDir(), "health.sqlite")
		argsLog := filepath.Join(t.TempDir(), "omlx-args.log")
		fakeBin := filepath.Join(t.TempDir(), "fake-omlx")
		script := fmt.Sprintf("#!/bin/sh\nprintf '%%s\\n' \"$*\" >> %q\nexec /bin/sleep 60\n", argsLog)
		// A child writes and closes the executable. Writing it in this process
		// leaves an O_CLOEXEC fd that a sibling fork can inherit, and Linux then
		// returns ETXTBSY when this test execs the file (golang/go#22315).
		if err := writeExecutableFromChild(fakeBin, script); err != nil {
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

		initConc := 2
		if customGlobalConc > 0 {
			initConc = customGlobalConc
		}
		backend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
			BinaryPath:            fakeBin,
			Host:                  "127.0.0.1",
			Port:                  daemonFreeLoopbackPort(t),
			HTTPClient:            daemonForwardingHTTPClientForFakeOMLX(t, srv),
			TotalMemoryBytes:      24 << 30,
			MemoryGuardGB:         15,
			HotCacheMaxSize:       "1GB",
			PagedSSDCacheMaxSize:  "32GB",
			MaxConcurrentRequests: initConc,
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

		lib := localmodels.New(localmodels.Options{
			StateDirectory:    stateDir,
			Backends:          []localmodels.LocalModelBackend{backend},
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

		var armSyncPause atomic.Bool
		syncEntered := make(chan struct{}, 1)
		syncRelease := make(chan struct{})
		var syncOnce sync.Once
		wrappedLib := &r6SyncPiHookLibrary{
			Library: lib,
			onSyncPi: func() {
				if armSyncPause.Load() {
					syncOnce.Do(func() {
						syncEntered <- struct{}{}
						<-syncRelease
					})
				}
			},
		}

		d := &Daemon{
			computerID:           "comp-r6-p1-3-" + mode,
			localModels:          wrappedLib,
			localModelsStateDir:  stateDir,
			defaultIdleUnloadTTL: 15 * time.Minute,
		}
		adapter := &daemonHealthAdapter{daemon: d}
		svc, err := lh.NewService(lh.ServiceOptions{
			DBPath:        dbPath,
			ComputerID:    d.computerID,
			KnobApplier:   adapter,
			DisableTicker: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = svc.Close() }()
		d.healthService = svc

		// Seed 1 LocalHealth SQLite quiet override.
		if _, err := svc.Store().SetOverride(lh.KnobForegroundQuietMs, "2500", "snap-r6-quiet", true); err != nil {
			t.Fatal(err)
		}
		quiet := uint64(2500)
		lib.SetForegroundQuietMs(&quiet)

		handler := localmodels.NewModelPresetsHTTPHandler(localmodels.ModelPresetsHTTPOptions{
			StateDir:        stateDir,
			Library:         lib,
			OnResetDefaults: d.ResetLocalModelDefaults,
		})

		// Seed A with process-level memory + hot-cache override.
		recSeedA := httptest.NewRecorder()
		handler.ServeHTTP(recSeedA, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(fmt.Sprintf(`{"model_id":%q,"apply_now":true,"preset":{"memory_guard_gb":%d,"hot_cache_max_size":%q,"max_tokens":1234}}`, modelA, seedAGuardGB, seedAHot)),
		))
		if recSeedA.Code != http.StatusOK {
			t.Fatalf("seed PUT A failed: %d %s", recSeedA.Code, recSeedA.Body.String())
		}
		waitArgs(fmt.Sprintf("--memory-guard-gb %d", seedAGuardGB), "--hot-cache-max-size "+seedAHot)

		if mode == "commit_err" {
			rawDB, err := healthdb.Open(dbPath)
			if err != nil {
				t.Fatalf("open raw sqlite: %v", err)
			}
			if _, err := rawDB.Exec(`
				CREATE TABLE r6_commit_parent (id INTEGER PRIMARY KEY);
				CREATE TABLE r6_commit_child (pid INTEGER REFERENCES r6_commit_parent(id) DEFERRABLE INITIALLY DEFERRED);
				CREATE TRIGGER r6_fail_commit AFTER DELETE ON tuning_overrides BEGIN
					INSERT INTO r6_commit_child(pid) VALUES (999);
				END;
			`); err != nil {
				_ = rawDB.Close()
				t.Fatalf("install deferred FK trigger: %v", err)
			}
			_ = rawDB.Close()
		}

		armSyncPause.Store(true)
		reqCtx, cancelReq := context.WithCancel(context.Background())
		defer cancelReq()
		delCh := make(chan *httptest.ResponseRecorder, 1)
		go func() {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodDelete, "/v1/local-models/presets?apply_now=true", nil).WithContext(reqCtx)
			handler.ServeHTTP(rec, req)
			delCh <- rec
		}()

		select {
		case <-syncEntered:
		case <-time.After(10 * time.Second):
			close(syncRelease)
			t.Fatal("timed out waiting for global reset to reach first SyncPiProfileStrict")
		}
		// At this point A reloaded and oMLX restarted to adaptive 15/1.
		waitArgs("--memory-guard-gb 15", "--hot-cache-max-size 1GB")

		// Idle B saves deferred limits and loads via ordinary Library.Act(ActionLoad).
		recDefB := httptest.NewRecorder()
		handler.ServeHTTP(recDefB, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(fmt.Sprintf(`{"model_id":%q,"apply_now":false,"preset":{"memory_guard_gb":%d,"hot_cache_max_size":%q,"max_tokens":2222}}`, modelB, bGuardGB, bHot)),
		))
		if recDefB.Code != http.StatusOK {
			close(syncRelease)
			t.Fatalf("deferred PUT B failed: %d %s", recDefB.Code, recDefB.Body.String())
		}
		if refusal, answered := lib.Act(context.Background(), localmodels.Action{Name: localmodels.ActionLoad, Model: modelB}, time.Now().Add(10*time.Second)); !answered || refusal != nil {
			close(syncRelease)
			t.Fatalf("Act(ActionLoad, B) failed: answered=%v refusal=%+v", answered, refusal)
		}
		linesBeforeFail := waitArgs(fmt.Sprintf("--memory-guard-gb %d", bGuardGB), "--hot-cache-max-size "+bHot)
		if backend.TuningOwnerModel() != modelB {
			close(syncRelease)
			t.Fatalf("expected B as owner before reset failure, got %q", backend.TuningOwnerModel())
		}

		if mode == "cancel" {
			cancelReq()
		}
		close(syncRelease)
		recDel := <-delCh
		if recDel.Code != http.StatusInternalServerError {
			t.Fatalf("expected HTTP 500 on %s failure, got %d %s", mode, recDel.Code, recDel.Body.String())
		}

		// 1. SQLite still holds the 1 quiet override (verify on fresh connection too).
		if overrides, err := svc.Store().ListOverrides(); err != nil || len(overrides) != 1 {
			t.Fatalf("expected 1 SQLite override preserved, got err=%v count=%d", err, len(overrides))
		}
		freshStore, err := lh.OpenStore(dbPath, nil)
		if err != nil {
			t.Fatalf("OpenStore(fresh): %v", err)
		}
		defer func() { _ = freshStore.Close() }()
		if overrides, err := freshStore.ListOverrides(); err != nil || len(overrides) != 1 {
			t.Fatalf("fresh store missing SQLite override: err=%v count=%d", err, len(overrides))
		}

		// 2. B's disk preset, active runtime preset, owner, override metadata,
		// live tuning, AND last subprocess launch args MUST all belong to B!
		if savedB, ok, err := lib.PresetStore().Get(modelB); err != nil || !ok || savedB.MemoryGuardGB == nil || *savedB.MemoryGuardGB != bGuardGB || savedB.HotCacheMaxSize != bHot {
			t.Fatalf("B disk preset corrupted: ok=%v err=%v saved=%+v", ok, err, savedB)
		}
		if rtB, ok := lib.PresetForRuntimeModel(modelB); !ok || rtB.MemoryGuardGB == nil || *rtB.MemoryGuardGB != bGuardGB || rtB.HotCacheMaxSize != bHot {
			t.Fatalf("B runtime preset corrupted: ok=%v rt=%+v", ok, rtB)
		}
		if owner := backend.TuningOwnerModel(); owner != modelB {
			t.Fatalf("TuningOwnerModel=%q want %q", owner, modelB)
		}
		if ov := backend.SnapshotModelGuardOverride(); ov == nil || ov.MemoryGuardGB == nil || *ov.MemoryGuardGB != bGuardGB || ov.HotCacheMaxSize != bHot {
			t.Fatalf("SnapshotModelGuardOverride=%+v want %dGB/%s", ov, bGuardGB, bHot)
		}
		cur := backend.CurrentRestartTuning()
		if cur.MemoryGuardGB != bGuardGB || cur.HotCacheMaxSize != bHot {
			t.Fatalf("CurrentRestartTuning=%+v want %dGB/%s", cur, bGuardGB, bHot)
		}
		if customGlobalConc > 0 {
			if cur.MaxConcurrentRequests != customGlobalConc {
				t.Fatalf("expected restored global MaxConcurrentRequests=%d composed with B override, got %d", customGlobalConc, cur.MaxConcurrentRequests)
			}
			if base := backend.DefaultMemoryGuard(); base.MaxConcurrentRequests != customGlobalConc {
				t.Fatalf("expected globalBaselineGuard.MaxConcurrentRequests=%d, got %d", customGlobalConc, base.MaxConcurrentRequests)
			}
			lines := waitArgs(
				fmt.Sprintf("--memory-guard-gb %d", bGuardGB),
				"--hot-cache-max-size "+bHot,
				fmt.Sprintf("--max-concurrent-requests %d", customGlobalConc),
			)
			if len(lines) != len(linesBeforeFail)+1 {
				t.Fatalf("expected exactly 1 composed global-restore restart, before=%d after=%d lines=%q", len(linesBeforeFail), len(lines), lines)
			}
		} else {
			rawArgs, err := os.ReadFile(argsLog)
			if err != nil {
				t.Fatalf("read argsLog: %v", err)
			}
			lines := strings.Split(strings.TrimSpace(string(rawArgs)), "\n")
			if len(lines) != len(linesBeforeFail) {
				t.Fatalf("rollback spuriously restarted oMLX over B: before=%d after=%d lines=%q", len(linesBeforeFail), len(lines), lines)
			}
			last := lines[len(lines)-1]
			if !strings.Contains(last, fmt.Sprintf("--memory-guard-gb %d", bGuardGB)) || !strings.Contains(last, "--hot-cache-max-size "+bHot) {
				t.Fatalf("last subprocess launch clobbered: %q", last)
			}
		}
	}

	t.Run("caller_cancel_after_b_loads_9gb_3gb", func(t *testing.T) {
		t.Parallel()
		runCase(t, 18, "2GB", 9, "3GB", 0, "cancel")
	})
	t.Run("real_sqlite_tx_commit_failure_after_b_loads_11gb_3gb", func(t *testing.T) {
		t.Parallel()
		runCase(t, 9, "2GB", 11, "3GB", 0, "commit_err")
	})
	t.Run("custom_global_concurrency_resynthesized_with_b_override_preserved", func(t *testing.T) {
		t.Parallel()
		runCase(t, 18, "2GB", 9, "3GB", 4, "commit_err")
	})
}

func TestR6P3_1_MemoryOnlyPiCompactionRollbackNeverSynthesizesDiskSettingsEntry(t *testing.T) {
	runSubtest := func(t *testing.T, failCommit bool) {
		t.Helper()
		stateDir := t.TempDir()
		dbPath := filepath.Join(t.TempDir(), "health.sqlite")

		var failReload atomic.Bool
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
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
				if failReload.Load() {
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

		modelA := lib.Snapshot().Models[0].ID
		piKey := lib.Snapshot().Models[0].PiModel

		d := &Daemon{
			computerID:           "comp-r6-p3-1",
			localModels:          lib,
			localModelsStateDir:  stateDir,
			defaultIdleUnloadTTL: 15 * time.Minute,
		}
		svc, err := lh.NewService(lh.ServiceOptions{
			DBPath:        dbPath,
			ComputerID:    d.computerID,
			KnobApplier:   &daemonHealthAdapter{daemon: d},
			DisableTicker: true,
		})
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = svc.Close() }()
		d.healthService = svc

		handler := localmodels.NewModelPresetsHTTPHandler(localmodels.ModelPresetsHTTPOptions{
			StateDir:        stateDir,
			Library:         lib,
			OnResetDefaults: d.ResetLocalModelDefaults,
		})

		recSeed := httptest.NewRecorder()
		handler.ServeHTTP(recSeed, httptest.NewRequest(
			http.MethodPut,
			"/v1/local-models/presets",
			strings.NewReader(`{"model_id":"`+modelA+`","apply_now":true,"preset":{"context_length":8192,"max_tokens":1234}}`),
		))
		if recSeed.Code != http.StatusOK {
			t.Fatalf("seed PUT failed: %d %s", recSeed.Code, recSeed.Body.String())
		}

		// Set ONLY in-memory Pi compaction override (zero settings.json entry!).
		pinative.SetPiCompactionTuningOverride(piKey, pinative.PiCompactionTuningOverride{
			ReserveTokens:    3333,
			KeepRecentTokens: 1111,
		})
		t.Cleanup(func() { pinative.DeletePiCompactionTuningOverride(piKey) })

		knobKey := lh.KnobPiCompactionPrefix + modelA
		if _, err := svc.Store().SetOverride(knobKey, "reserve=3333,keep=1111", "snap-r6-p3-1", true); err != nil {
			t.Fatal(err)
		}

		hasCompactionEntry := func() bool {
			t.Helper()
			raw, err := os.ReadFile(filepath.Join(stateDir, "pi-home", ".pi", "agent", "settings.json"))
			if errors.Is(err, os.ErrNotExist) {
				return false
			}
			if err != nil {
				t.Fatalf("read settings.json: %v", err)
			}
			var doc map[string]any
			if err := json.Unmarshal(raw, &doc); err != nil {
				t.Fatalf("parse settings.json: %v", err)
			}
			comp, _ := doc["compaction"].(map[string]any)
			ovMap, _ := comp["modelOverrides"].(map[string]any)
			_, ok := ovMap[piKey]
			return ok
		}

		if hasCompactionEntry() {
			t.Fatalf("expected no settings.json modelOverrides entry for %q before reset", piKey)
		}

		if failCommit {
			rawDB, err := healthdb.Open(dbPath)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := rawDB.Exec(`
				CREATE TABLE r6_p3_parent (id INTEGER PRIMARY KEY);
				CREATE TABLE r6_p3_child (pid INTEGER REFERENCES r6_p3_parent(id) DEFERRABLE INITIALLY DEFERRED);
				CREATE TRIGGER r6_p3_fail AFTER DELETE ON tuning_overrides BEGIN
					INSERT INTO r6_p3_child(pid) VALUES (999);
				END;
			`); err != nil {
				_ = rawDB.Close()
				t.Fatal(err)
			}
			_ = rawDB.Close()
		} else {
			failReload.Store(true)
		}

		recDel := httptest.NewRecorder()
		handler.ServeHTTP(recDel, httptest.NewRequest(http.MethodDelete, "/v1/local-models/presets?apply_now=true", nil))
		if recDel.Code != http.StatusInternalServerError {
			t.Fatalf("expected HTTP 500, got %d %s", recDel.Code, recDel.Body.String())
		}

		// In-memory override and SQLite row MUST be restored, while settings.json
		// MUST NOT have a synthesized disk entry created!
		ov, ok := pinative.GetPiCompactionTuningOverride(piKey)
		if !ok || ov.ReserveTokens != 3333 || ov.KeepRecentTokens != 1111 {
			t.Fatalf("in-memory Pi compaction override not restored: ok=%v ov=%+v", ok, ov)
		}
		if overrides, err := svc.Store().ListOverrides(); err != nil || len(overrides) != 1 {
			t.Fatalf("SQLite override not preserved: err=%v count=%d", err, len(overrides))
		}
		if hasCompactionEntry() {
			raw, _ := os.ReadFile(filepath.Join(stateDir, "pi-home", ".pi", "agent", "settings.json"))
			t.Fatalf("memory-only Pi compaction rollback synthesized settings.json entry for %q: content=%s", piKey, string(raw))
		}
	}

	t.Run("reload_failure", func(t *testing.T) {
		runSubtest(t, false)
	})
	t.Run("real_sqlite_tx_commit_failure", func(t *testing.T) {
		runSubtest(t, true)
	})
	t.Run("direct_restore_never_creates_absent_settings_file", func(t *testing.T) {
		stateDir := t.TempDir()
		agentDir := filepath.Join(stateDir, "pi-home", ".pi", "agent")
		key := "localmodels-lib-omlx-model-a-8b/model-a-8b"
		pinative.SetPiCompactionTuningOverride(key, pinative.PiCompactionTuningOverride{
			ReserveTokens:    3333,
			KeepRecentTokens: 1111,
		})
		t.Cleanup(func() { pinative.DeletePiCompactionTuningOverride(key) })

		snap, err := pinative.SnapshotPiCompactionOverride(agentDir, key, stateDir)
		if err != nil {
			t.Fatalf("SnapshotPiCompactionOverride: %v", err)
		}
		if !snap.InMemoryExisted || snap.EntryExisted {
			t.Fatalf("expected InMemoryExisted=true EntryExisted=false, got %+v", snap)
		}
		pinative.DeletePiCompactionTuningOverride(key)
		if err := pinative.RestorePiCompactionOverride(agentDir, snap, "test_r6_p3_1", stateDir); err != nil {
			t.Fatalf("RestorePiCompactionOverride: %v", err)
		}
		ov, ok := pinative.GetPiCompactionTuningOverride(key)
		if !ok || ov.ReserveTokens != 3333 || ov.KeepRecentTokens != 1111 {
			t.Fatalf("in-memory override not restored: ok=%v ov=%+v", ok, ov)
		}
		if _, statErr := os.Stat(filepath.Join(agentDir, "settings.json")); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("RestorePiCompactionOverride spuriously created absent settings.json: statErr=%v", statErr)
		}
	})
}
