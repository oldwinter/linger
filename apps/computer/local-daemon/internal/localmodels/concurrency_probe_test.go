package localmodels

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func uint64Ptr(v uint64) *uint64 { return &v }

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestKitProbeServesImmediatelyAndDefersWarmup(t *testing.T) {
	fake := newFakeTool(t)
	published := &recorder{}
	lib := newLibrary(t, fake, published, time.Second)
	warmed := make(chan string, 2)
	lib.warmupPrefix = func(ctx context.Context, target PrefixWarmupTarget) (bool, error) {
		warmed <- target.ModelID
		return true, nil
	}
	row := model(testModel, "loaded")
	withWarmup(row)
	row["concurrency"] = 2
	after, _ := json.Marshal(status(row))
	key := strings.Repeat("d", 64)
	row["runtime"].(map[string]any)["probe_key"] = key
	fake.write("status.json", status(row))
	release := make(chan struct{})
	var calls atomic.Int32
	fake.serveRuntime(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Path != "/v1/runtimes/"+testModel+"/capacity" || r.Header.Get(kitInstanceHeader) != testLoadID {
			t.Error("wrong capacity target")
		}
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		fake.write("status.json", json.RawMessage(after))
		_ = json.NewEncoder(w).Encode(map[string]any{"model_id": testModel, "instance_id": testLoadID, "probe_usage": [][2]int{{12, 3}}})
	})
	for range 2 {
		got := modelState(lib.Refresh(t.Context()), testModel)
		if got == nil || got.State != "loaded" || got.Endpoint == nil || got.Concurrency == nil || *got.Concurrency != 1 || got.ConcurrencyProbing != nil || len(warmed) > 0 {
			t.Fatalf("bad pending state %+v", got)
		}
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	if err := lib.EnsureLoaded(ctx, testPiModel); err != nil {
		t.Fatalf("first chat waited for capacity: %v", err)
	}
	close(release)
	// Refresh can start warm-up before publishing the measured capacity.
	waitFor(t, "probe refresh and prefill", func() bool {
		got := modelState(published.last(), testModel)
		return len(warmed) == 1 && got != nil && got.State == "loaded" && got.Endpoint != nil &&
			got.Concurrency != nil && *got.Concurrency == 2 && got.ConcurrencyProbing == nil
	})
	count := calls.Load()
	if count != 1 {
		t.Fatalf("got %d probes", count)
	}
}

func TestKitProbeUnknownAndReload(t *testing.T) {
	fake := newFakeTool(t)
	published := &recorder{}
	lib := newLibrary(t, fake, published, time.Second)
	release := make(chan struct{}, 1)
	fake.serveRuntime(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	})
	row := model(testModel, "loaded")
	row["concurrency"] = 4
	servingFixture(row)["probe_key"] = strings.Repeat("f", 64)
	for _, id := range []string{testLoadID, strings.Repeat("b", 32)} {
		row["instance_id"] = id
		fake.write("status.json", status(row))
		if got := modelState(lib.Refresh(t.Context()), testModel); got == nil || got.State != "loaded" || got.Concurrency == nil || *got.Concurrency != 1 {
			t.Fatalf("not pending %+v", got)
		}
		release <- struct{}{}
		// Wait for publication, not just process exit. The completion refresh
		// must consume the old row before we replace it with the next load.
		waitFor(t, "inconclusive probe refresh", func() bool {
			lib.mu.Lock()
			defer lib.mu.Unlock()
			return lib.probes[testModel] == nil
		})
		if got := modelState(lib.Refresh(t.Context()), testModel); got == nil || got.State != "loaded" || got.Concurrency == nil || *got.Concurrency != 1 {
			t.Fatalf("not conservative %+v", got)
		}
	}
}

func TestKitProbeCancelledOnUnload(t *testing.T) {
	fake := newFakeTool(t)
	lib := newLibrary(t, fake, &recorder{}, time.Second)
	row := model(testModel, "loaded")
	servingFixture(row)["probe_key"] = strings.Repeat("f", 64)
	fake.write("status.json", status(row))
	var started atomic.Bool
	fake.serveRuntime(func(w http.ResponseWriter, r *http.Request) {
		started.Store(true)
		<-r.Context().Done()
	})
	lib.Refresh(t.Context())
	waitFor(t, "probe running", started.Load)
	fake.write("status.json", status(model(testModel, "idle")))
	lib.Refresh(t.Context())
	lib.mu.Lock()
	defer lib.mu.Unlock()
	if len(lib.probes) != 0 || len(lib.probeAttempts) != 0 || len(lib.runtimeByModel) != 0 {
		t.Fatal("unload retained probe or runtime")
	}
}

func TestReconcileProbesPreservesManagedMLXKitRuntimeAndAppliesUnifiedCap(t *testing.T) {
	t.Parallel()

	fake := newFakeTool(t)
	var omlxWarmups atomic.Int32
	var kitWarmups atomic.Int32
	lib := New(Options{
		Tool: &fake.tool,
		Environment: map[string]string{
			"LOCALMODELS_FAKE_TOOL": "1",
			"GORACE":                "atexit_sleep_ms=0",
			"PYTHONHOME":            "/elsewhere",
			"PATH":                  os.Getenv("PATH"),
		},
		JobDirectory:         filepath.Join(t.TempDir(), "jobs"),
		HostTotalMemoryBytes: 24 << 30,
		ProgressInterval:     time.Second,
		WarmupOMLXPrefix: func(context.Context, PrefixWarmupTarget) (bool, error) {
			omlxWarmups.Add(1)
			t.Error("direct oMLX warm-up must not run for a managed MLX Kit load")
			return true, nil
		},
		WarmupPrefix: func(context.Context, PrefixWarmupTarget) (bool, error) {
			kitWarmups.Add(1)
			t.Error("Kit static warm-up must not run when Kit opts out")
			return true, nil
		},
	})
	t.Cleanup(lib.Close)

	row := model(testModel, "loaded")
	row["engine"] = EngineMLX
	row["pool"] = "unified"
	row["memory_bytes"] = uint64(13 << 30)
	row["concurrency"] = 4
	runtimeRow := servingFixture(row)
	runtimeRow["engine_family"] = EngineMLX
	row["model_runtime"] = map[string]any{
		"schema":      "localmodels.model-runtime/v1",
		"model_id":    testModel,
		"instance_id": testLoadID,
		"revision":    "f5cd3f8f801762a4",
		"state":       "loaded",
		"resources": map[string]any{
			"effective_context_window": 32768,
			"degraded":                 false,
			"effective_concurrency":    4,
		},
		"inference": map[string]any{
			"protocol":          "openai-chat",
			"reasoning_efforts": []string{"low", "medium", "high"},
			"vision":            false,
			"json_schema":       "supported_streaming",
		},
		"optimizations": map[string]any{
			"prefix_warmup":      false,
			"room_warmup":        false,
			"conversation_cache": true,
			"prefill_progress":   false,
		},
	}
	fake.write("status.json", status(row))

	snap := lib.Refresh(t.Context())
	got := modelState(snap, testModel)
	if got == nil || got.State != "loaded" {
		t.Fatalf("managed MLX model not loaded after Refresh: %+v", got)
	}
	if got.Concurrency == nil || *got.Concurrency != 1 {
		var gotVal uint64
		if got.Concurrency != nil {
			gotVal = *got.Concurrency
		}
		t.Fatalf("unified memory safety cap not applied to managed MLX model: nil=%v got=%d, want 1", got.Concurrency == nil, gotVal)
	}

	lib.mu.Lock()
	obs, hasObs := lib.runtimeByModel[testModel]
	activeWarmup := lib.prefixWarmups[testModel]
	warmedCount := len(lib.prefixWarmed)
	probeCount := len(lib.probes)
	lib.mu.Unlock()
	if !hasObs || obs.instanceID != testLoadID || !obs.roomWarmupDisabled || obs.warmup != nil {
		t.Fatalf("reconcileProbes failed to preserve managed MLX Kit observation: present=%v obs=%+v", hasObs, obs)
	}
	if obs.concurrency != 1 {
		t.Fatalf("managed MLX Kit observation concurrency = %d, want unified-capped 1", obs.concurrency)
	}
	if probeCount != 0 {
		t.Fatalf("managed MLX model scheduled %d capacity probes, want 0", probeCount)
	}
	if activeWarmup != nil || warmedCount != 0 || omlxWarmups.Load() != 0 || kitWarmups.Load() != 0 {
		t.Fatalf("managed MLX Kit opt-out triggered warmup: active=%v warmed=%d omlx=%d kit=%d", activeWarmup != nil, warmedCount, omlxWarmups.Load(), kitWarmups.Load())
	}

	binding := lib.ResolvePiModel(testPiModel)
	if binding.RoomWarmup || binding.DirectOMLXWarmup {
		t.Fatalf("managed MLX Kit opt-out allowed Room warmup: %+v", binding)
	}
	if binding.Concurrency != 1 {
		t.Fatalf("ResolvePiModel concurrency = %d, want unified-capped 1", binding.Concurrency)
	}
	if plan := lib.ProbeRoomWarmup(t.Context(), testPiModel); plan.Probed || plan.Request != nil {
		t.Fatalf("ProbeRoomWarmup unexpectedly probed opted-out managed MLX model: %+v", plan)
	}

	// Unloading the managed MLX model must drop the preserved observation.
	idleRow := model(testModel, "idle")
	idleRow["engine"] = EngineMLX
	idleRow["pool"] = "unified"
	fake.write("status.json", status(idleRow))
	lib.Refresh(t.Context())
	lib.mu.Lock()
	_, stillPresent := lib.runtimeByModel[testModel]
	lib.mu.Unlock()
	if stillPresent {
		t.Fatal("unloaded managed MLX model retained stale runtime observation")
	}
}
