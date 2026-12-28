package edgemodel_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
)

const mb = int64(1024 * 1024)

type dynamicTelemetry struct {
	mu  sync.RWMutex
	tel edgemodel.DeviceTelemetry
	cb  func()
}

func (d *dynamicTelemetry) Set(tel edgemodel.DeviceTelemetry) {
	d.mu.Lock()
	d.tel = tel
	d.mu.Unlock()
}

func (d *dynamicTelemetry) ReadTelemetry() edgemodel.DeviceTelemetry {
	d.mu.RLock()
	tel := d.tel
	cb := d.cb
	d.mu.RUnlock()
	if cb != nil {
		cb()
	}
	return tel
}

type lifecycleTestBridge struct {
	kind       edgemodel.BackendKind
	details    []edgemodel.BridgeModelInfo
	probeFn    func(ctx context.Context) (edgemodel.ProbeResult, error)
	loadFn     func(ctx context.Context, id edgemodel.ModelID) error
	unloadFn   func(ctx context.Context, id edgemodel.ModelID) error
	generateFn func(ctx context.Context, req edgemodel.TextRequest) (edgemodel.TextResponse, error)
	embedFn    func(ctx context.Context, texts []string) ([][]float32, error)

	mu            sync.Mutex
	activeLoads   map[edgemodel.ModelID]int
	loadedModels  map[edgemodel.ModelID]bool
	unloadCalls   int
	peakActiveMB  int64
	budgetBreach  int64
	memoryMBByID  map[edgemodel.ModelID]int64
	capMB         int64
	loadCallCount atomic.Int64
}

func newLifecycleTestBridge(capMB int64, details []edgemodel.BridgeModelInfo) *lifecycleTestBridge {
	mem := make(map[edgemodel.ModelID]int64, len(details))
	for _, d := range details {
		mem[edgemodel.ModelID(d.ID)] = int64(d.MemoryMB)
	}
	return &lifecycleTestBridge{
		kind:         edgemodel.BackendLlamaCpp,
		details:      details,
		activeLoads:  make(map[edgemodel.ModelID]int),
		loadedModels: make(map[edgemodel.ModelID]bool),
		memoryMBByID: mem,
		capMB:        capMB,
	}
}

func (b *lifecycleTestBridge) Name() edgemodel.BackendKind { return b.kind }

func (b *lifecycleTestBridge) Probe(ctx context.Context) (edgemodel.ProbeResult, error) {
	if b.probeFn != nil {
		return b.probeFn(ctx)
	}
	ids := make([]string, 0, len(b.details))
	for _, d := range b.details {
		ids = append(ids, d.ID)
	}
	return edgemodel.ProbeResult{
		Reachable:    true,
		Backend:      b.kind,
		Models:       ids,
		ModelDetails: append([]edgemodel.BridgeModelInfo(nil), b.details...),
	}, nil
}

func (b *lifecycleTestBridge) recordOccupancyLocked() {
	seen := make(map[edgemodel.ModelID]bool)
	var totalMB int64
	for id, loaded := range b.loadedModels {
		if loaded {
			seen[id] = true
			totalMB += b.memoryMBByID[id]
		}
	}
	for id, n := range b.activeLoads {
		if n > 0 && !seen[id] {
			seen[id] = true
			totalMB += b.memoryMBByID[id]
		}
	}
	if totalMB > b.peakActiveMB {
		b.peakActiveMB = totalMB
	}
	if b.capMB > 0 && totalMB > b.capMB {
		b.budgetBreach++
	}
}

func (b *lifecycleTestBridge) LoadModel(ctx context.Context, id edgemodel.ModelID) error {
	b.loadCallCount.Add(1)
	b.mu.Lock()
	b.activeLoads[id]++
	b.recordOccupancyLocked()
	b.mu.Unlock()

	var err error
	defer func() {
		b.mu.Lock()
		b.activeLoads[id]--
		if b.activeLoads[id] <= 0 {
			delete(b.activeLoads, id)
		}
		if err == nil {
			b.loadedModels[id] = true
			b.recordOccupancyLocked()
		}
		b.mu.Unlock()
	}()

	if b.loadFn != nil {
		err = b.loadFn(ctx, id)
	}
	return err
}

func (b *lifecycleTestBridge) UnloadModel(ctx context.Context, id edgemodel.ModelID) error {
	b.mu.Lock()
	b.unloadCalls++
	delete(b.loadedModels, id)
	b.mu.Unlock()
	if b.unloadFn != nil {
		return b.unloadFn(ctx, id)
	}
	return nil
}

func (b *lifecycleTestBridge) GenerateText(ctx context.Context, req edgemodel.TextRequest) (edgemodel.TextResponse, error) {
	if b.generateFn != nil {
		return b.generateFn(ctx, req)
	}
	return edgemodel.TextResponse{Text: `{"title":"OK","cleaned_text":"ok"}`, Backend: b.kind}, nil
}

func (b *lifecycleTestBridge) Embed(ctx context.Context, texts []string) ([][]float32, error) {
	if b.embedFn != nil {
		return b.embedFn(ctx, texts)
	}
	out := make([][]float32, len(texts))
	for i := range out {
		out[i] = []float32{1, 0, 0, 0}
	}
	return out, nil
}

func findProfile(t *testing.T, models []edgemodel.ModelProfile, id edgemodel.ModelID) edgemodel.ModelProfile {
	t.Helper()
	for _, m := range models {
		if m.ID == id {
			return m
		}
	}
	t.Fatalf("model %q missing from status", id)
	return edgemodel.ModelProfile{}
}

func TestTypedGuardrailErrorsIdempotentReloadAndUnloadRecovery(t *testing.T) {
	t.Parallel()
	bridge := newLifecycleTestBridge(1000, []edgemodel.BridgeModelInfo{
		{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
	})

	tel := &dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
		BatteryPercent:    90,
		AvailableMemoryMB: 4096,
		Thermal:           edgemodel.ThermalNominal,
	}}
	em := edgemodel.New(config.EdgeAIPreferences{
		Enabled:           true,
		Backend:           "auto",
		MaxMemoryMB:       1000,
		MinBatteryPercent: 20,
		ThermalGuard:      "balanced",
	})
	em.SetTelemetryProvider(tel)
	em.SetBridgeEngine(bridge)
	_ = em.ProbeBridge(context.Background())

	// Unknown model returns typed ErrUnknownModel.
	if err := em.LoadModel("non-existent-model"); !errors.Is(err, edgemodel.ErrUnknownModel) {
		t.Fatalf("expected ErrUnknownModel, got %v", err)
	}
	if err := em.UnloadModel("non-existent-model"); !errors.Is(err, edgemodel.ErrUnknownModel) {
		t.Fatalf("expected ErrUnknownModel on unload, got %v", err)
	}

	// Single model within 1000 MB cap succeeds.
	if err := em.LoadModel(edgemodel.ModelTinyText05B); err != nil {
		t.Fatalf("LoadModel(tiny): %v", err)
	}
	if got := em.ResidentMemoryBytes(); got != 600*mb {
		t.Fatalf("ResidentMemoryBytes() = %d, want %d", got, 600*mb)
	}
	if got := em.ReservedMemoryBytes(); got != 0 {
		t.Fatalf("ReservedMemoryBytes() = %d, want 0", got)
	}

	// Idempotent reload does not double-count memory or re-invoke bridge loader.
	beforeCalls := bridge.loadCallCount.Load()
	if err := em.LoadModel(edgemodel.ModelTinyText05B); err != nil {
		t.Fatalf("idempotent reload failed: %v", err)
	}
	if bridge.loadCallCount.Load() != beforeCalls {
		t.Fatalf("idempotent reload triggered extra bridge load call")
	}

	// Second 600 MB model exceeds cumulative 1000 MB cap with typed GuardrailError.
	err := em.LoadModel(edgemodel.ModelEdgeChat15B)
	if !errors.Is(err, edgemodel.ErrGuardrailBlocked) || !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
		t.Fatalf("expected ErrGuardrailBlocked + ErrMemoryBudgetExceeded, got %v", err)
	}
	var gErr *edgemodel.GuardrailError
	if !errors.As(err, &gErr) || gErr.ModelID != edgemodel.ModelEdgeChat15B || gErr.ReasonCode != "memory_budget_exceeded" || gErr.RequestedBytes != 1200*mb || gErr.MaxAllowedBytes != 1000*mb {
		t.Fatalf("unexpected GuardrailError details: %+v", gErr)
	}

	// Rejected model reports ModelStatePaused while budget is tight, then recovers to Ready
	// automatically once UnloadModel frees the first model's budget.
	if p := findProfile(t, em.Status().Models, edgemodel.ModelEdgeChat15B); p.State != edgemodel.ModelStatePaused {
		t.Fatalf("expected rejected 1.5B model paused while blocked, got %s", p.State)
	}
	if err := em.UnloadModel(edgemodel.ModelTinyText05B); err != nil {
		t.Fatalf("UnloadModel(tiny): %v", err)
	}
	if got := em.ResidentMemoryBytes(); got != 0 {
		t.Fatalf("ResidentMemoryBytes() after unload = %d, want 0", got)
	}
	if p := findProfile(t, em.Status().Models, edgemodel.ModelEdgeChat15B); p.State != edgemodel.ModelStateReady {
		t.Fatalf("expected 1.5B model to recover from paused to ready after unload freed budget, got %s", p.State)
	}

	// Loading second model now succeeds.
	if err := em.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
		t.Fatalf("LoadModel(1.5B) after unload: %v", err)
	}
	if got := em.ResidentMemoryBytes(); got != 600*mb {
		t.Fatalf("ResidentMemoryBytes() = %d, want %d", got, 600*mb)
	}

	// UnloadAll and Close leave zero resident and zero reserved bytes.
	if err := em.UnloadAll(); err != nil {
		t.Fatalf("UnloadAll: %v", err)
	}
	if em.ResidentMemoryBytes() != 0 || em.ReservedMemoryBytes() != 0 {
		t.Fatalf("expected 0 resident & reserved after UnloadAll, got res=%d rsv=%d", em.ResidentMemoryBytes(), em.ReservedMemoryBytes())
	}
	if err := em.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if err := em.Close(); err != nil {
		t.Fatalf("idempotent second Close: %v", err)
	}
}

func TestConcurrentAsyncLoadModelAtomicReservationNeverExceedsCapOrLeaks(t *testing.T) {
	t.Parallel()
	const capMB = int64(1000)

	t.Run("ParallelLoadsUnderTightCapHaveZeroBudgetBreaches", func(t *testing.T) {
		t.Parallel()
		for iter := 0; iter < 5; iter++ {
			bridge := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
				{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
				{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
				{ID: string(edgemodel.ModelEmbedMultilingual), MemoryMB: 500, Status: edgemodel.ModelStateReady},
				{ID: string(edgemodel.ModelASRWhisperTiny), MemoryMB: 500, Status: edgemodel.ModelStateReady},
			})
			bridge.loadFn = func(ctx context.Context, _ edgemodel.ModelID) error {
				select {
				case <-time.After(15 * time.Millisecond):
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			}

			em := edgemodel.New(config.EdgeAIPreferences{
				Enabled:           true,
				Backend:           "auto",
				MaxMemoryMB:       int(capMB),
				MinBatteryPercent: 20,
				ThermalGuard:      "balanced",
			})
			em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
				BatteryPercent:    95,
				AvailableMemoryMB: 4096,
				Thermal:           edgemodel.ThermalNominal,
			}})
			em.SetBridgeEngine(bridge)
			_ = em.ProbeBridge(context.Background())

			models := []edgemodel.ModelID{
				edgemodel.ModelTinyText05B,
				edgemodel.ModelEdgeChat15B,
				edgemodel.ModelEmbedMultilingual,
				edgemodel.ModelASRWhisperTiny,
			}

			start := make(chan struct{})
			var wg sync.WaitGroup
			var budgetBreaches atomic.Int64
			for _, id := range models {
				for rep := 0; rep < 2; rep++ {
					wg.Add(1)
					go func(mid edgemodel.ModelID) {
						defer wg.Done()
						<-start
						_ = em.LoadModelContext(context.Background(), mid)
						total := em.ResidentMemoryBytes() + em.ReservedMemoryBytes()
						// Deduplicated resident+reserved is checked separately below; also check status budget.
						_ = total
						if em.ResidentMemoryBytes() > capMB*mb {
							budgetBreaches.Add(1)
						}
					}(id)
				}
			}
			close(start)
			wg.Wait()

			bridge.mu.Lock()
			breaches := bridge.budgetBreach
			peak := bridge.peakActiveMB
			bridge.mu.Unlock()
			if breaches != 0 || budgetBreaches.Load() != 0 {
				t.Fatalf("iter %d: cumulative budget breached (bridgeBreaches=%d residentBreaches=%d peakMB=%d capMB=%d)",
					iter, breaches, budgetBreaches.Load(), peak, capMB)
			}
			if peak > capMB {
				t.Fatalf("iter %d: peak active memory %d MB exceeded cap %d MB", iter, peak, capMB)
			}
			if got := em.ReservedMemoryBytes(); got != 0 {
				t.Fatalf("iter %d: leaked %d reserved bytes after concurrent loads", iter, got)
			}
			if got := em.ResidentMemoryBytes(); got > capMB*mb {
				t.Fatalf("iter %d: final resident bytes %d exceeded cap %d", iter, got, capMB*mb)
			}
		}
	})

	t.Run("FailedCancelledAndPanickingLoadsReleaseReservationWithZeroLeak", func(t *testing.T) {
		t.Parallel()
		started := make(chan struct{})
		release := make(chan struct{})
		var mode atomic.Int32 // 1=error, 2=cancel, 3=panic

		bridge := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridge.loadFn = func(ctx context.Context, id edgemodel.ModelID) error {
			if id != edgemodel.ModelTinyText05B {
				return nil
			}
			switch mode.Load() {
			case 1:
				close(started)
				<-release
				return errors.New("simulated weight load failure")
			case 2:
				<-ctx.Done()
				return ctx.Err()
			case 3:
				panic("simulated native loader panic")
			default:
				return nil
			}
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       int(capMB),
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(bridge)
		_ = em.ProbeBridge(context.Background())

		// 1. In-flight reservation blocks a second 600 MB model while active, then releases on failure.
		mode.Store(1)
		errCh := make(chan error, 1)
		go func() {
			errCh <- em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-started

		if got := em.ReservedMemoryBytes(); got != 600*mb {
			t.Fatalf("expected 600 MB reserved while load is in flight, got %d", got)
		}
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected second 600 MB load blocked by in-flight reservation, got %v", err)
		}

		close(release)
		if err := <-errCh; err == nil {
			t.Fatal("expected simulated load failure")
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected 0 reserved bytes after failed load, got %d", got)
		}

		// 2. Cancelled context releases reservation with 0 leak.
		mode.Store(2)
		cancelCtx, cancel := context.WithCancel(context.Background())
		go func() {
			time.Sleep(15 * time.Millisecond)
			cancel()
		}()
		if err := em.LoadModelContext(cancelCtx, edgemodel.ModelTinyText05B); !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected 0 reserved bytes after cancelled load, got %d", got)
		}

		// 3. Panicking loader still releases reservation via defer.
		mode.Store(3)
		panicked := false
		func() {
			defer func() {
				if r := recover(); r != nil {
					panicked = true
				}
			}()
			_ = em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		if !panicked {
			t.Fatal("expected simulated panic to propagate")
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected 0 reserved bytes after panicking load, got %d", got)
		}

		// After all failed/cancelled/panicking loads, 1.5B fits cleanly and succeeds.
		mode.Store(0)
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
			t.Fatalf("expected LoadModel(1.5B) to succeed with 0 leaked budget, got %v", err)
		}
	})

	t.Run("ConcurrentUnloadCancelsStaleInFlightLoadCommit", func(t *testing.T) {
		t.Parallel()
		started := make(chan struct{})
		release := make(chan struct{})
		bridge := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridge.loadFn = func(_ context.Context, _ edgemodel.ModelID) error {
			close(started)
			<-release
			return nil
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       int(capMB),
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(bridge)
		_ = em.ProbeBridge(context.Background())

		errCh := make(chan error, 1)
		go func() {
			errCh <- em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-started

		// UnloadModel races while LoadModelContext is still warming weights.
		if err := em.UnloadModel(edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("UnloadModel: %v", err)
		}
		close(release)

		if err := <-errCh; !errors.Is(err, context.Canceled) {
			t.Fatalf("expected superseded load to fail with context.Canceled, got %v", err)
		}
		if p := findProfile(t, em.Status().Models, edgemodel.ModelTinyText05B); p.State != edgemodel.ModelStateReady {
			t.Fatalf("expected unloaded model to stay ready, got %s", p.State)
		}
		if em.ResidentMemoryBytes() != 0 || em.ReservedMemoryBytes() != 0 {
			t.Fatalf("expected 0 resident and reserved bytes, got res=%d rsv=%d", em.ResidentMemoryBytes(), em.ReservedMemoryBytes())
		}
	})

	t.Run("ConcurrentBridgeInferenceCallsRespectInFlightReservationCap", func(t *testing.T) {
		t.Parallel()
		firstEntered := make(chan struct{})
		releaseFirst := make(chan struct{})
		var activeModels atomic.Int32
		var maxConcurrentDistinct atomic.Int32

		bridge := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridge.generateFn = func(ctx context.Context, req edgemodel.TextRequest) (edgemodel.TextResponse, error) {
			cur := activeModels.Add(1)
			for {
				prev := maxConcurrentDistinct.Load()
				if cur <= prev || maxConcurrentDistinct.CompareAndSwap(prev, cur) {
					break
				}
			}
			defer activeModels.Add(-1)

			if req.Model == edgemodel.ModelTinyText05B {
				close(firstEntered)
				select {
				case <-releaseFirst:
				case <-ctx.Done():
					return edgemodel.TextResponse{}, ctx.Err()
				}
				return edgemodel.TextResponse{
					Text:    `{"title":"Bridge Note","cleaned_text":"Done.","tags":["work"],"todos":["Ship"]}`,
					Backend: edgemodel.BackendLlamaCpp,
				}, nil
			}
			return edgemodel.TextResponse{
				Text:    "Bridge emergency answer [1].",
				Backend: edgemodel.BackendLlamaCpp,
			}, nil
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       int(capMB),
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(bridge)
		_ = em.ProbeBridge(context.Background())

		noteCh := make(chan edgemodel.StructuredPocketNote, 1)
		go func() {
			note, _ := em.StructurePocketNote(context.Background(), "um ship release checklist")
			noteCh <- note
		}()
		<-firstEntered

		// While TinyText05B (600 MB) is executing on the bridge, AnswerOfflineEmergency
		// (EdgeChat15B, 600 MB) would push cumulative to 1200 MB > 1000 MB, so it must
		// degrade cleanly to BackendBuiltin instead of concurrently invoking the bridge.
		ans, err := em.AnswerOfflineEmergency(context.Background(), "When is release?", []edgemodel.GroundingItem{
			{SourceType: "memory", SourceID: "m1", Title: "Release", Snippet: "Ship Friday"},
		})
		if err != nil {
			t.Fatalf("AnswerOfflineEmergency: %v", err)
		}
		if ans.Backend != edgemodel.BackendBuiltin {
			t.Fatalf("expected concurrent 1.5B inference to fall back to builtin under 1000 MB cap, got %s", ans.Backend)
		}
		if maxConcurrentDistinct.Load() > 1 {
			t.Fatalf("expected at most 1 600 MB model active on bridge at once, got %d", maxConcurrentDistinct.Load())
		}

		close(releaseFirst)
		note := <-noteCh
		if note.Backend != edgemodel.BackendLlamaCpp {
			t.Fatalf("expected first inference to complete on bridge, got %s", note.Backend)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected 0 reserved bytes after inference completes, got %d", got)
		}
	})
}

func TestModelStatePausedReachabilityGuardrailsAndCleanRecovery(t *testing.T) {
	t.Parallel()

	t.Run("BuiltinModeThermalAndBatteryPauseAndRecover", func(t *testing.T) {
		t.Parallel()
		tel := &dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    85,
			Charging:          false,
			AvailableMemoryMB: 2048,
			Thermal:           edgemodel.ThermalNominal,
		}}
		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "builtin",
			MaxMemoryMB:       1024,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(tel)

		if err := em.LoadModel(edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("LoadModel(tiny): %v", err)
		}
		if p := findProfile(t, em.Status().Models, edgemodel.ModelTinyText05B); p.State != edgemodel.ModelStateLoaded {
			t.Fatalf("expected loaded before thermal spike, got %s", p.State)
		}

		// Thermal spike pauses all loaded models in Status() even in builtin-only mode.
		tel.Set(edgemodel.DeviceTelemetry{
			BatteryPercent:    85,
			AvailableMemoryMB: 2048,
			Thermal:           edgemodel.ThermalSerious,
		})
		st := em.Status()
		if !st.Budget.Degraded || st.Budget.ReasonCode != "thermal_throttle" {
			t.Fatalf("expected thermal_throttle budget, got %+v", st.Budget)
		}
		if p := findProfile(t, st.Models, edgemodel.ModelTinyText05B); p.State != edgemodel.ModelStatePaused {
			t.Fatalf("expected ModelTinyText05B paused under thermal throttle, got %s", p.State)
		}
		if p := findProfile(t, st.Models, edgemodel.ModelEmbedMultilingual); p.State != edgemodel.ModelStatePaused {
			t.Fatalf("expected default-loaded ModelEmbedMultilingual paused under thermal throttle, got %s", p.State)
		}

		// Attempting to load another model while paused fails with typed ErrThermalThrottled.
		if err := em.LoadModel(edgemodel.ModelASRWhisperTiny); !errors.Is(err, edgemodel.ErrThermalThrottled) {
			t.Fatalf("expected ErrThermalThrottled, got %v", err)
		}
		if p := findProfile(t, em.Status().Models, edgemodel.ModelASRWhisperTiny); p.State != edgemodel.ModelStatePaused {
			t.Fatalf("expected blocked load target paused while thermal throttled, got %s", p.State)
		}

		// Thermal clears -> previously loaded models recover to Loaded; blocked target recovers to Ready.
		tel.Set(edgemodel.DeviceTelemetry{
			BatteryPercent:    85,
			AvailableMemoryMB: 2048,
			Thermal:           edgemodel.ThermalNominal,
		})
		st = em.Status()
		if st.Budget.Degraded || !st.Budget.Allowed {
			t.Fatalf("expected healthy budget after thermal recovery, got %+v", st.Budget)
		}
		if p := findProfile(t, st.Models, edgemodel.ModelTinyText05B); p.State != edgemodel.ModelStateLoaded {
			t.Fatalf("expected ModelTinyText05B recovered to loaded, got %s", p.State)
		}
		if p := findProfile(t, st.Models, edgemodel.ModelASRWhisperTiny); p.State != edgemodel.ModelStateReady {
			t.Fatalf("expected ModelASRWhisperTiny recovered to ready, got %s", p.State)
		}

		// Low battery unplugged pauses loaded models; plugging in recovers immediately.
		tel.Set(edgemodel.DeviceTelemetry{
			BatteryPercent:    10,
			Charging:          false,
			AvailableMemoryMB: 2048,
			Thermal:           edgemodel.ThermalNominal,
		})
		if p := findProfile(t, em.Status().Models, edgemodel.ModelTinyText05B); p.State != edgemodel.ModelStatePaused {
			t.Fatalf("expected paused under low battery, got %s", p.State)
		}
		if err := em.LoadModel(edgemodel.ModelASRWhisperTiny); !errors.Is(err, edgemodel.ErrLowBattery) {
			t.Fatalf("expected ErrLowBattery, got %v", err)
		}
		tel.Set(edgemodel.DeviceTelemetry{
			BatteryPercent:    10,
			Charging:          true,
			AvailableMemoryMB: 2048,
			Thermal:           edgemodel.ThermalNominal,
		})
		if p := findProfile(t, em.Status().Models, edgemodel.ModelTinyText05B); p.State != edgemodel.ModelStateLoaded {
			t.Fatalf("expected recovered to loaded when charging, got %s", p.State)
		}
	})

	t.Run("BlockedReloadOfAlreadyLoadedModelPreservesResidentAccounting", func(t *testing.T) {
		t.Parallel()
		bridge := newLifecycleTestBridge(1000, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		tel := &dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    90,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}}
		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       1000,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(tel)
		em.SetBridgeEngine(bridge)
		_ = em.ProbeBridge(context.Background())

		if err := em.LoadModel(edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("LoadModel(tiny): %v", err)
		}

		// Thermal spike + retry LoadModel(tiny) must NOT drop tiny's 600 MB residency.
		tel.Set(edgemodel.DeviceTelemetry{
			BatteryPercent:    90,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalSerious,
		})
		if err := em.LoadModel(edgemodel.ModelTinyText05B); !errors.Is(err, edgemodel.ErrThermalThrottled) {
			t.Fatalf("expected ErrThermalThrottled on reload while throttled, got %v", err)
		}
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("blocked reload leaked resident memory: got %d, want %d", got, 600*mb)
		}
		if p := findProfile(t, em.Status().Models, edgemodel.ModelTinyText05B); p.State != edgemodel.ModelStatePaused {
			t.Fatalf("expected ModelTinyText05B paused while throttled, got %s", p.State)
		}

		// Thermal recovers: tiny returns to Loaded, and 1.5B is still rejected because tiny's 600 MB is intact.
		tel.Set(edgemodel.DeviceTelemetry{
			BatteryPercent:    90,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		})
		if p := findProfile(t, em.Status().Models, edgemodel.ModelTinyText05B); p.State != edgemodel.ModelStateLoaded {
			t.Fatalf("expected ModelTinyText05B recovered to loaded, got %s", p.State)
		}
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected 1.5B rejected because tiny 600 MB remained resident, got %v", err)
		}
	})

	t.Run("ReentrantTelemetryProviderNeverDeadlocksOrRaces", func(t *testing.T) {
		t.Parallel()
		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "builtin",
			MaxMemoryMB:       1024,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		tel := &dynamicTelemetry{
			tel: edgemodel.DeviceTelemetry{
				BatteryPercent:    80,
				AvailableMemoryMB: 2048,
				Thermal:           edgemodel.ThermalNominal,
			},
			cb: func() {
				// Re-entering EdgeModel read methods from TelemetryProvider must not deadlock.
				_ = em.Preferences()
				_ = em.ResidentMemoryBytes()
				_ = em.ReservedMemoryBytes()
			},
		}
		em.SetTelemetryProvider(tel)

		var wg sync.WaitGroup
		for i := 0; i < 4; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				for j := 0; j < 20; j++ {
					if idx%2 == 0 {
						em.SetTelemetryProvider(tel)
						_ = em.Status()
						_ = em.GuardrailStatus()
					} else {
						_ = em.EvaluateBudget(edgemodel.ModelTinyText05B)
						_ = em.LoadModel(edgemodel.ModelTinyText05B)
						_ = em.UnloadModel(edgemodel.ModelTinyText05B)
					}
				}
			}(i)
		}
		wg.Wait()
	})
}

func TestBridgeAuthForwardingTokenRedactionAndHTTP401_503Handling(t *testing.T) {
	t.Parallel()

	t.Run("BearerTokenForwardedAcrossConfigureProbeDiscoverAndRedactedInErrors", func(t *testing.T) {
		t.Parallel()
		const secretToken = "edge-ipc-secret-token-98765"
		var sawAuthHeader atomic.Int64
		var forceUnauthorized atomic.Bool

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			auth := r.Header.Get("Authorization")
			if forceUnauthorized.Load() || auth != "Bearer "+secretToken {
				w.WriteHeader(http.StatusUnauthorized)
				// Intentionally echo the token inside the error payload to prove client-side redaction.
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]string{
						"code":    "unauthorized_" + secretToken,
						"message": "rejected token " + secretToken,
					},
				})
				return
			}
			sawAuthHeader.Add(1)
			switch r.URL.Path {
			case "/v1/health":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status":        "ok",
					"backend":       "litert",
					"thermal_state": "nominal",
					"battery_safe":  true,
				})
			case "/v1/models":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"backend": "litert",
					"data": []map[string]any{
						{"id": string(edgemodel.ModelTinyText05B), "memory_mb": 400, "status": "ready"},
					},
				})
			case "/v1/chat/completions":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"model": string(edgemodel.ModelTinyText05B),
					"choices": []map[string]any{
						{"message": map[string]string{"content": `{"title":"Auth Note","cleaned_text":"Verified.","tags":["auth"],"todos":[]}`}},
					},
				})
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		// Control characters in bearer token are rejected cleanly without echoing the token.
		if _, err := edgemodel.NewLocalBridgeEngineWithToken(edgemodel.BackendLiteRT, srv.URL, "bad\r\ntoken"); !errors.Is(err, edgemodel.ErrInvalidBridgeToken) {
			t.Fatalf("expected ErrInvalidBridgeToken, got %v", err)
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:   true,
			Backend:   "auto",
			BridgeURL: srv.URL,
		})
		if err := em.SetBridgeBearerToken("bad\ntoken"); !errors.Is(err, edgemodel.ErrInvalidBridgeToken) {
			t.Fatalf("expected SetBridgeBearerToken to reject control chars, got %v", err)
		}

		// Without token, probe fails unauthorized (401).
		st := em.ProbeBridge(context.Background())
		if st.BridgeReachable {
			t.Fatalf("expected unreachable without bearer token, got %+v", st)
		}

		// Install token via SetBridgeBearerToken; Configure preserves it across backend rebuilds.
		if err := em.SetBridgeBearerToken(secretToken); err != nil {
			t.Fatalf("SetBridgeBearerToken: %v", err)
		}
		em.Configure(config.EdgeAIPreferences{
			Enabled:   true,
			Backend:   "litert",
			BridgeURL: srv.URL,
		})
		st = em.ProbeBridge(context.Background())
		if !st.BridgeReachable || st.ActiveBackend != edgemodel.BackendLiteRT || sawAuthHeader.Load() == 0 {
			t.Fatalf("expected authenticated litert bridge after Configure, got %+v (authCalls=%d)", st, sawAuthHeader.Load())
		}

		// DiscoverBridge inherits EdgeModel's configured bearer token for zero-token candidates.
		emDisc := edgemodel.New(config.EdgeAIPreferences{Enabled: true, Backend: "auto"})
		if err := emDisc.SetBridgeBearerToken(secretToken); err != nil {
			t.Fatalf("SetBridgeBearerToken(emDisc): %v", err)
		}
		stDisc, err := emDisc.DiscoverBridge(context.Background(), edgemodel.BridgeCandidate{
			Name:    "local-litert",
			Backend: edgemodel.BackendLiteRT,
			URL:     srv.URL,
		})
		if err != nil || !stDisc.BridgeReachable {
			t.Fatalf("expected DiscoverBridge with inherited token to succeed, got st=%+v err=%v", stDisc, err)
		}

		// Force 401 with echoed token: error must wrap ErrBridgeUnauthorized and NEVER leak secretToken.
		forceUnauthorized.Store(true)
		eng, err := edgemodel.NewLocalBridgeEngineWithToken(edgemodel.BackendLiteRT, srv.URL, secretToken)
		if err != nil {
			t.Fatalf("NewLocalBridgeEngineWithToken: %v", err)
		}
		defer eng.Close()

		_, probeErr := eng.Probe(context.Background())
		if !errors.Is(probeErr, edgemodel.ErrBridgeUnauthorized) {
			t.Fatalf("expected ErrBridgeUnauthorized from Probe, got %v", probeErr)
		}
		if strings.Contains(probeErr.Error(), secretToken) {
			t.Fatalf("token leaked in Probe error: %q", probeErr.Error())
		}
		var httpErr *edgemodel.BridgeHTTPError
		if !errors.As(probeErr, &httpErr) || httpErr.StatusCode != http.StatusUnauthorized || strings.Contains(httpErr.Message, secretToken) || strings.Contains(httpErr.Code, secretToken) {
			t.Fatalf("unexpected or unredacted BridgeHTTPError: %+v", httpErr)
		}

		st = em.ProbeBridge(context.Background())
		if st.BridgeReachable || strings.Contains(st.LastProbeErr, secretToken) {
			t.Fatalf("token leaked in EngineStatus.LastProbeErr: %+v", st)
		}
	})

	t.Run("HTTP503HealthAndRunnerlessBackendHandlingAndBuiltinFallback", func(t *testing.T) {
		t.Parallel()
		var healthStatus atomic.Int32
		healthStatus.Store(http.StatusServiceUnavailable)
		var runnerReady atomic.Bool

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/health":
				if healthStatus.Load() == http.StatusServiceUnavailable {
					w.WriteHeader(http.StatusServiceUnavailable)
					_ = json.NewEncoder(w).Encode(map[string]any{
						"status":        "unavailable",
						"backend":       "litert",
						"thermal_state": "critical",
						"error": map[string]string{
							"code":    "backend_unavailable",
							"message": "LiteRT runner not initialized",
						},
					})
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status":        "ok",
					"backend":       "litert",
					"thermal_state": "nominal",
					"battery_safe":  true,
				})
			case "/v1/models":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"backend": "litert",
					"data": []map[string]any{
						{"id": string(edgemodel.ModelTinyText05B), "memory_mb": 400, "status": "ready"},
						{"id": string(edgemodel.ModelEmbedMultilingual), "memory_mb": 192, "status": "ready"},
					},
				})
			case "/v1/chat/completions":
				if !runnerReady.Load() {
					w.WriteHeader(http.StatusServiceUnavailable)
					_ = json.NewEncoder(w).Encode(map[string]any{
						"error": map[string]string{
							"code":    "backend_unavailable",
							"message": "LiteRT runner unavailable",
						},
					})
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"model": string(edgemodel.ModelTinyText05B),
					"choices": []map[string]any{
						{"message": map[string]string{"content": `{"title":"LiteRT Ready","cleaned_text":"Runner active.","tags":["litert"],"todos":[]}`}},
					},
				})
			case "/v1/embeddings":
				if !runnerReady.Load() {
					w.WriteHeader(http.StatusServiceUnavailable)
					_ = json.NewEncoder(w).Encode(map[string]any{
						"error": map[string]string{
							"code":    "backend_unavailable",
							"message": "LiteRT embed runner unavailable",
						},
					})
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"data": []map[string]any{{"index": 0, "embedding": []float32{0.6, 0.8, 0.0, 0.0}}},
				})
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		eng, err := edgemodel.NewLocalBridgeEngine(edgemodel.BackendLiteRT, srv.URL)
		if err != nil {
			t.Fatalf("NewLocalBridgeEngine: %v", err)
		}
		defer eng.Close()

		// 1. /v1/health returning 503 must report Reachable=false with ErrBridgeUnavailable
		// even though /v1/models would return 200.
		res, err := eng.Probe(context.Background())
		if res.Reachable || !errors.Is(err, edgemodel.ErrBridgeUnavailable) {
			t.Fatalf("expected unreachable + ErrBridgeUnavailable on /v1/health 503, got res=%+v err=%v", res, err)
		}
		var httpErr *edgemodel.BridgeHTTPError
		if !errors.As(err, &httpErr) || httpErr.StatusCode != http.StatusServiceUnavailable || httpErr.Code != "backend_unavailable" {
			t.Fatalf("unexpected BridgeHTTPError on /v1/health 503: %+v", httpErr)
		}

		// 2. /v1/health recovers to 200, but runner-less backend returns 503 on generate & embed:
		// direct calls return ErrBridgeUnavailable, while EdgeModel gracefully falls back to Builtin.
		healthStatus.Store(http.StatusOK)
		res, err = eng.Probe(context.Background())
		if err != nil || !res.Reachable {
			t.Fatalf("expected reachable once /v1/health returns 200, got res=%+v err=%v", res, err)
		}
		if _, err := eng.GenerateText(context.Background(), edgemodel.TextRequest{Model: edgemodel.ModelTinyText05B, Prompt: "hi"}); !errors.Is(err, edgemodel.ErrBridgeUnavailable) {
			t.Fatalf("expected ErrBridgeUnavailable on runner-less 503 GenerateText, got %v", err)
		}
		if _, err := eng.Embed(context.Background(), []string{"hi"}); !errors.Is(err, edgemodel.ErrBridgeUnavailable) {
			t.Fatalf("expected ErrBridgeUnavailable on runner-less 503 Embed, got %v", err)
		}

		em := edgemodel.New(config.EdgeAIPreferences{Enabled: true, Backend: "auto", BridgeURL: srv.URL, MaxMemoryMB: 1024})
		_ = em.ProbeBridge(context.Background())
		note, err := em.StructurePocketNote(context.Background(), "um ship android release")
		if err != nil || note.Backend != edgemodel.BackendBuiltin {
			t.Fatalf("expected builtin fallback on runner-less 503, got note=%+v err=%v", note, err)
		}
		vecs, err := em.EmbedTexts(context.Background(), []string{"release"})
		if err != nil || len(vecs) != 1 || len(vecs[0]) != edgemodel.DefaultEmbeddingDim {
			t.Fatalf("expected builtin embedding fallback on runner-less 503, got len=%d err=%v", len(vecs), err)
		}

		// 3. Once runner becomes ready, bridge serves generation and embeddings cleanly.
		runnerReady.Store(true)
		note, err = em.StructurePocketNote(context.Background(), "ship android release")
		if err != nil || note.Backend != edgemodel.BackendLiteRT || note.Title != "LiteRT Ready" {
			t.Fatalf("expected litert after runner ready, got note=%+v err=%v", note, err)
		}
		vecs, err = em.EmbedTexts(context.Background(), []string{"release"})
		if err != nil || len(vecs) != 1 || len(vecs[0]) != 4 {
			t.Fatalf("expected bridge embedding dim 4 after runner ready, got vecs=%v err=%v", vecs, err)
		}
	})

	t.Run("URLValidationHardeningContextCancellationAndOversizedErrorBody", func(t *testing.T) {
		t.Parallel()
		for _, bad := range []string{
			"http://127.0.0.1:11435?",
			"http://127.0.0.1:11435#",
			"http://127.0.0.1:0",
			"http://127.0.0.1:70000",
			"http:127.0.0.1:11435",
		} {
			if _, err := edgemodel.ValidateLoopbackBridgeURL(bad); !errors.Is(err, edgemodel.ErrBridgeNotLoopback) {
				t.Fatalf("ValidateLoopbackBridgeURL(%q) = %v, want ErrBridgeNotLoopback", bad, err)
			}
		}

		// Oversized 503 response body is bounded cleanly by io.LimitReader without hanging or OOM.
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/health" {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":{"code":"busy","message":"` + strings.Repeat("x", 64*1024) + `"}}`))
				return
			}
			select {
			case <-time.After(2 * time.Second):
				w.WriteHeader(http.StatusOK)
			case <-r.Context().Done():
			}
		}))
		defer srv.Close()

		eng, err := edgemodel.NewLocalBridgeEngine(edgemodel.BackendLlamaCpp, srv.URL)
		if err != nil {
			t.Fatalf("NewLocalBridgeEngine: %v", err)
		}
		defer eng.Close()

		if _, err := eng.Probe(context.Background()); !errors.Is(err, edgemodel.ErrBridgeUnavailable) {
			t.Fatalf("expected ErrBridgeUnavailable for oversized 503 body, got %v", err)
		}

		// Pre-cancelled context propagates context.Canceled across Probe, GenerateText, Embed, and AutoDiscoverLocalBridge.
		cancelledCtx, cancel := context.WithCancel(context.Background())
		cancel()

		if _, err := eng.Probe(cancelledCtx); !errors.Is(err, context.Canceled) {
			t.Fatalf("Probe cancelled ctx: got %v, want context.Canceled", err)
		}
		if _, err := eng.GenerateText(cancelledCtx, edgemodel.TextRequest{Model: edgemodel.ModelTinyText05B, Prompt: "hi"}); !errors.Is(err, context.Canceled) {
			t.Fatalf("GenerateText cancelled ctx: got %v, want context.Canceled", err)
		}
		if _, err := eng.Embed(cancelledCtx, []string{"hi"}); !errors.Is(err, context.Canceled) {
			t.Fatalf("Embed cancelled ctx: got %v, want context.Canceled", err)
		}
		if _, err := edgemodel.AutoDiscoverLocalBridge(cancelledCtx, edgemodel.BridgeCandidate{
			Name:    "slow",
			Backend: edgemodel.BackendLlamaCpp,
			URL:     srv.URL,
		}); !errors.Is(err, context.Canceled) {
			t.Fatalf("AutoDiscoverLocalBridge cancelled ctx: got %v, want context.Canceled", err)
		}

		// Mid-flight cancellation during GenerateText aborts promptly.
		slowDone := make(chan struct{})
		slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-time.After(3 * time.Second):
				w.WriteHeader(http.StatusOK)
			case <-slowDone:
			case <-r.Context().Done():
			}
		}))
		defer slowSrv.Close()
		defer close(slowDone)

		slowEng, err := edgemodel.NewLocalBridgeEngine(edgemodel.BackendLlamaCpp, slowSrv.URL)
		if err != nil {
			t.Fatalf("NewLocalBridgeEngine(slow): %v", err)
		}
		defer slowEng.Close()

		tCtx, tCancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
		defer tCancel()
		start := time.Now()
		_, err = slowEng.GenerateText(tCtx, edgemodel.TextRequest{Model: edgemodel.ModelTinyText05B, Prompt: "hi"})
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected DeadlineExceeded on slow GenerateText, got %v", err)
		}
		if elapsed := time.Since(start); elapsed > time.Second {
			t.Fatalf("context cancellation took too long: %v", elapsed)
		}

		// Dual-stack localhost URL resolves and connects to an IPv4 127.0.0.1 test server.
		portIdx := strings.LastIndex(srv.URL, ":")
		localhostURL := fmt.Sprintf("http://localhost:%s", srv.URL[portIdx+1:])
		lhEng, err := edgemodel.NewLocalBridgeEngine(edgemodel.BackendLlamaCpp, localhostURL)
		if err != nil {
			t.Fatalf("NewLocalBridgeEngine(localhost): %v", err)
		}
		defer lhEng.Close()
		if _, err := lhEng.Probe(context.Background()); !errors.Is(err, edgemodel.ErrBridgeUnavailable) {
			t.Fatalf("expected localhost dial to reach 127.0.0.1 server and return ErrBridgeUnavailable, got %v", err)
		}
	})

	t.Run("ModelsEndpoint401_503NegativeHealthLimitAndCatalogResetOnDisconnect", func(t *testing.T) {
		t.Parallel()
		var modelsCode atomic.Int32
		modelsCode.Store(http.StatusUnauthorized)

		llamaSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/health":
				http.NotFound(w, r) // standard llama.cpp without /v1/health
			case "/v1/models":
				w.WriteHeader(int(modelsCode.Load()))
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]string{"code": "auth_or_busy"}})
			default:
				http.NotFound(w, r)
			}
		}))
		defer llamaSrv.Close()

		eng, err := edgemodel.NewLocalBridgeEngine(edgemodel.BackendLlamaCpp, llamaSrv.URL)
		if err != nil {
			t.Fatalf("NewLocalBridgeEngine: %v", err)
		}
		defer eng.Close()

		if _, err := eng.Probe(context.Background()); !errors.Is(err, edgemodel.ErrBridgeUnauthorized) {
			t.Fatalf("expected ErrBridgeUnauthorized on /v1/models 401, got %v", err)
		}
		modelsCode.Store(http.StatusServiceUnavailable)
		if _, err := eng.Probe(context.Background()); !errors.Is(err, edgemodel.ErrBridgeUnavailable) {
			t.Fatalf("expected ErrBridgeUnavailable on /v1/models 503, got %v", err)
		}

		// Invalid token in discovery returns ErrInvalidBridgeToken and never serializes tokens to JSON.
		disc, err := edgemodel.AutoDiscoverLocalBridge(context.Background(), edgemodel.BridgeCandidate{
			Name:        "bad-token",
			Backend:     edgemodel.BackendLlamaCpp,
			URL:         llamaSrv.URL,
			BearerToken: "secret\r\ninjected",
		})
		if !errors.Is(err, edgemodel.ErrInvalidBridgeToken) {
			t.Fatalf("expected ErrInvalidBridgeToken from AutoDiscoverLocalBridge, got %v", err)
		}
		rawJSON, mErr := json.Marshal(disc)
		if mErr != nil || strings.Contains(string(rawJSON), "injected") {
			t.Fatalf("DiscoveryResult JSON marshal leaked bearer token or failed: err=%v json=%s", mErr, rawJSON)
		}

		// Negative /v1/health memory_limit_mb fails closed, and disconnecting a corrupted
		// bridge restores default catalog MemoryBytes cleanly.
		badBridgeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/health":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status":          "ok",
					"backend":         "llama_cpp",
					"thermal_state":   "nominal",
					"battery_safe":    true,
					"memory_limit_mb": -128,
				})
			case "/v1/models":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"backend": "llama_cpp",
					"data": []map[string]any{
						{"id": string(edgemodel.ModelTinyText05B), "memory_mb": -50, "status": "ready"},
					},
				})
			}
		}))
		defer badBridgeSrv.Close()

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:     true,
			Backend:     "auto",
			BridgeURL:   badBridgeSrv.URL,
			MaxMemoryMB: 1024,
		})
		st := em.ProbeBridge(context.Background())
		if st.Budget.Allowed || st.Budget.ReasonCode != "memory_budget_exceeded" {
			t.Fatalf("expected negative health memory_limit_mb to fail closed, got %+v", st.Budget)
		}
		em.SetBridgeEngine(nil)
		restored := findProfile(t, em.Status().Models, edgemodel.ModelTinyText05B)
		if restored.MemoryBytes != 480*mb || restored.ActiveBackend != edgemodel.BackendBuiltin {
			t.Fatalf("expected catalog defaults restored after disconnect, got %+v", restored)
		}
	})
}

func TestSetBridgeEngineSamePointerAndDiscoverBridgeNeverLeakReservations(t *testing.T) {
	t.Parallel()
	const capMB = int64(1000)

	t.Run("SetBridgeEngineSamePointerDuringLoadAndInference", func(t *testing.T) {
		t.Parallel()
		loadEntered := make(chan struct{})
		releaseLoad := make(chan struct{})
		genEntered := make(chan struct{})
		releaseGen := make(chan struct{})

		bridge := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridge.loadFn = func(ctx context.Context, id edgemodel.ModelID) error {
			if id == edgemodel.ModelTinyText05B {
				close(loadEntered)
				select {
				case <-releaseLoad:
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			return nil
		}
		bridge.generateFn = func(ctx context.Context, _ edgemodel.TextRequest) (edgemodel.TextResponse, error) {
			close(genEntered)
			select {
			case <-releaseGen:
				return edgemodel.TextResponse{
					Text:    `{"title":"Same Pointer","cleaned_text":"No leak.","tags":["edge"],"todos":[]}`,
					Backend: edgemodel.BackendLlamaCpp,
				}, nil
			case <-ctx.Done():
				return edgemodel.TextResponse{}, ctx.Err()
			}
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       int(capMB),
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(bridge)
		_ = em.ProbeBridge(context.Background())

		// 1. Concurrent SetBridgeEngine(same) while LoadModelContext holds a 600 MB reservation.
		loadErrCh := make(chan error, 1)
		go func() {
			loadErrCh <- em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-loadEntered

		if got := em.ReservedMemoryBytes(); got != 600*mb {
			t.Fatalf("expected 600 MB reserved before SetBridgeEngine(same), got %d", got)
		}

		var sameWG sync.WaitGroup
		for i := 0; i < 4; i++ {
			sameWG.Add(1)
			go func() {
				defer sameWG.Done()
				for j := 0; j < 10; j++ {
					em.SetBridgeEngine(bridge)
				}
			}()
		}
		sameWG.Wait()

		// Reservation must remain active and block a second 600 MB model under the 1000 MB cap.
		if got := em.ReservedMemoryBytes(); got != 600*mb {
			t.Fatalf("expected 600 MB still reserved after SetBridgeEngine(same), got %d", got)
		}
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected 1.5B load blocked by active 600 MB reservation, got %v", err)
		}

		close(releaseLoad)
		if err := <-loadErrCh; err != nil {
			t.Fatalf("LoadModelContext failed after SetBridgeEngine(same): %v", err)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("leaked %d reserved bytes after LoadModelContext + SetBridgeEngine(same)", got)
		}
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("ResidentMemoryBytes() = %d, want %d", got, 600*mb)
		}

		// 2. Unload, then repeat with an in-flight inference call + concurrent SetBridgeEngine(same).
		if err := em.UnloadModel(edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("UnloadModel(tiny): %v", err)
		}
		noteCh := make(chan edgemodel.StructuredPocketNote, 1)
		go func() {
			note, _ := em.StructurePocketNote(context.Background(), "um verify same pointer release")
			noteCh <- note
		}()
		<-genEntered

		em.SetBridgeEngine(bridge)
		if got := em.ReservedMemoryBytes(); got != 600*mb {
			t.Fatalf("expected 600 MB reserved during inference after SetBridgeEngine(same), got %d", got)
		}

		close(releaseGen)
		note := <-noteCh
		if note.Backend != edgemodel.BackendLlamaCpp {
			t.Fatalf("expected bridge inference to succeed, got backend=%s", note.Backend)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("leaked %d reserved bytes after inference + SetBridgeEngine(same)", got)
		}

		// Subsequent load of a 600 MB model must succeed with zero stale reservation overhead.
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
			t.Fatalf("expected LoadModel(1.5B) to succeed with 0 leaked reservation, got %v", err)
		}
	})

	t.Run("DiscoverBridgeReplacementRetainsDetachedLeaseWithoutCorruptingNewLeases", func(t *testing.T) {
		t.Parallel()
		oldEntered := make(chan struct{})
		releaseOld := make(chan struct{})

		oldBridge := newLifecycleTestBridge(1500, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		oldBridge.loadFn = func(ctx context.Context, _ edgemodel.ModelID) error {
			close(oldEntered)
			select {
			case <-releaseOld:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		}

		newGenEntered := make(chan struct{})
		releaseNewGen := make(chan struct{})
		newSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/health":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status":        "ok",
					"backend":       "litert",
					"thermal_state": "nominal",
					"battery_safe":  true,
				})
			case "/v1/models":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"backend": "litert",
					"data": []map[string]any{
						{"id": string(edgemodel.ModelTinyText05B), "memory_mb": 600, "status": "ready"},
					},
				})
			case "/v1/chat/completions":
				close(newGenEntered)
				select {
				case <-releaseNewGen:
					_ = json.NewEncoder(w).Encode(map[string]any{
						"model": string(edgemodel.ModelTinyText05B),
						"choices": []map[string]any{
							{"message": map[string]string{"content": `{"title":"New Bridge","cleaned_text":"OK","tags":["edge"],"todos":[]}`}},
						},
					})
				case <-r.Context().Done():
				}
			default:
				http.NotFound(w, r)
			}
		}))
		defer newSrv.Close()

		// 1500 MB cap allows both detached gen1 (600 MB) and gen2 (600 MB) leases simultaneously (1200 MB <= 1500 MB)
		// while proving they are NOT deduplicated across generations and release independently.
		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       1500,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(oldBridge)
		_ = em.ProbeBridge(context.Background())

		oldErrCh := make(chan error, 1)
		go func() {
			oldErrCh <- em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-oldEntered

		// DiscoverBridge replaces oldBridge with a newly constructed LocalBridgeEngine;
		// the still-running gen1 load MUST remain charged in ReservedMemoryBytes().
		st, err := em.DiscoverBridge(context.Background(), edgemodel.BridgeCandidate{
			Name:    "new-litert",
			Backend: edgemodel.BackendLiteRT,
			URL:     newSrv.URL,
		})
		if err != nil || !st.BridgeReachable || st.ActiveBackend != edgemodel.BackendLiteRT {
			t.Fatalf("DiscoverBridge failed: st=%+v err=%v", st, err)
		}
		if got := em.ReservedMemoryBytes(); got != 600*mb {
			t.Fatalf("expected detached gen1 lease retained (600 MB) on discovered bridge, got %d", got)
		}

		// Start a new inference lease for the SAME ModelID on gen2 BEFORE releasing gen1.
		newNoteCh := make(chan edgemodel.StructuredPocketNote, 1)
		go func() {
			note, _ := em.StructurePocketNote(context.Background(), "um run on discovered bridge")
			newNoteCh <- note
		}()
		<-newGenEntered

		// Both generations' 600 MB leases must be summed (1200 MB), NOT deduplicated.
		if got := em.ReservedMemoryBytes(); got != 1200*mb {
			t.Fatalf("expected 1200 MB reserved across gen1+gen2 leases, got %d", got)
		}

		// Completing the old gen1 load must release only gen1's lease and NOT corrupt gen2's lease.
		close(releaseOld)
		if err := <-oldErrCh; !errors.Is(err, context.Canceled) {
			t.Fatalf("expected old bridge load superseded with context.Canceled, got %v", err)
		}
		if got := em.ReservedMemoryBytes(); got != 600*mb {
			t.Fatalf("old bridge cleanup corrupted new bridge lease: ReservedMemoryBytes() = %d, want %d", got, 600*mb)
		}
		if got := em.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("old bridge cleanup polluted new bridge residency: ResidentMemoryBytes() = %d, want 0", got)
		}

		close(releaseNewGen)
		note := <-newNoteCh
		if note.Backend != edgemodel.BackendLiteRT {
			t.Fatalf("expected new litert bridge inference, got %s", note.Backend)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected 0 reserved bytes after new bridge inference completes, got %d", got)
		}
	})
}

func TestDetachedInFlightLeasesEnforceMemoryCapAcrossLifecycleReplacements(t *testing.T) {
	t.Parallel()
	const capMB = int64(600)

	newBlockedSetup := func(t *testing.T) (*edgemodel.EdgeModel, *lifecycleTestBridge, chan error, chan struct{}) {
		t.Helper()
		entered := make(chan struct{})
		release := make(chan struct{})
		oldBridge := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		oldBridge.loadFn = func(ctx context.Context, _ edgemodel.ModelID) error {
			close(entered)
			select {
			case <-release:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       int(capMB),
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(oldBridge)
		_ = em.ProbeBridge(context.Background())

		errCh := make(chan error, 1)
		go func() {
			errCh <- em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-entered
		return em, oldBridge, errCh, release
	}

	cases := []struct {
		name   string
		mutate func(t *testing.T, em *edgemodel.EdgeModel)
	}{
		{
			name: "Close",
			mutate: func(t *testing.T, em *edgemodel.EdgeModel) {
				t.Helper()
				if err := em.Close(); err != nil {
					t.Fatalf("Close: %v", err)
				}
			},
		},
		{
			name: "SetBridgeEngineNil",
			mutate: func(_ *testing.T, em *edgemodel.EdgeModel) {
				em.SetBridgeEngine(nil)
			},
		},
		{
			name: "SetBridgeEngineDifferent",
			mutate: func(t *testing.T, em *edgemodel.EdgeModel) {
				t.Helper()
				newBridge := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
					{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 300, Status: edgemodel.ModelStateReady},
					{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 300, Status: edgemodel.ModelStateReady},
				})
				em.SetBridgeEngine(newBridge)
				st := em.ProbeBridge(context.Background())
				if !st.BridgeReachable {
					t.Fatalf("expected replacement bridge reachable, got %+v", st)
				}
			},
		},
		{
			name: "DiscoverBridgeReplacement",
			mutate: func(t *testing.T, em *edgemodel.EdgeModel) {
				t.Helper()
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					switch r.URL.Path {
					case "/v1/health":
						_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "backend": "litert", "thermal_state": "nominal", "battery_safe": true})
					case "/v1/models":
						_ = json.NewEncoder(w).Encode(map[string]any{
							"backend": "litert",
							"data": []map[string]any{
								{"id": string(edgemodel.ModelTinyText05B), "memory_mb": 300, "status": "ready"},
								{"id": string(edgemodel.ModelEdgeChat15B), "memory_mb": 300, "status": "ready"},
							},
						})
					}
				}))
				t.Cleanup(srv.Close)
				st, err := em.DiscoverBridge(context.Background(), edgemodel.BridgeCandidate{
					Name:    "replacement-litert",
					Backend: edgemodel.BackendLiteRT,
					URL:     srv.URL,
				})
				if err != nil || !st.BridgeReachable {
					t.Fatalf("DiscoverBridge replacement failed: st=%+v err=%v", st, err)
				}
			},
		},
		{
			name: "ConfigureSwitchToBuiltin",
			mutate: func(_ *testing.T, em *edgemodel.EdgeModel) {
				em.Configure(config.EdgeAIPreferences{
					Enabled:           true,
					Backend:           "builtin",
					BridgeURL:         "",
					MaxMemoryMB:       int(capMB),
					MinBatteryPercent: 20,
					ThermalGuard:      "balanced",
				})
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			em, _, oldErrCh, releaseOld := newBlockedSetup(t)
			tc.mutate(t, em)

			// Detached 600 MB lease must remain charged under the 600 MB cap.
			if got := em.ReservedMemoryBytes(); got < 600*mb {
				t.Fatalf("expected ReservedMemoryBytes() >= 600 MB while detached loader is blocked, got %d", got)
			}

			// Loading either another catalog model or the same model ID (builtin or new bridge)
			// must be rejected while the detached 600 MB lease is still executing.
			if err := em.LoadModel(edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
				t.Fatalf("expected LoadModel(1.5B) rejected with ErrMemoryBudgetExceeded under detached 600 MB lease, got %v", err)
			}
			if err := em.LoadModel(edgemodel.ModelTinyText05B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
				t.Fatalf("expected LoadModel(0.5B) rejected with ErrMemoryBudgetExceeded under detached 600 MB lease, got %v", err)
			}

			// Unblock detached loader: it must abort cleanly, release its exact leaseID,
			// and NOT pollute the new generation's resident accounting.
			close(releaseOld)
			if err := <-oldErrCh; !errors.Is(err, context.Canceled) {
				t.Fatalf("expected detached load to fail with context.Canceled, got %v", err)
			}
			if got := em.ReservedMemoryBytes(); got != 0 {
				t.Fatalf("expected ReservedMemoryBytes() == 0 after detached load exited, got %d", got)
			}
			if got := em.ResidentMemoryBytes(); got != 0 {
				t.Fatalf("detached load polluted new generation ResidentMemoryBytes() = %d, want 0", got)
			}
			if p := findProfile(t, em.Status().Models, edgemodel.ModelTinyText05B); p.State == edgemodel.ModelStateLoaded {
				t.Fatalf("detached load polluted catalog model state: %+v", p)
			}

			// Budget is now restored, so loading ModelEdgeChat15B succeeds cleanly.
			if err := em.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
				t.Fatalf("expected LoadModel(1.5B) to succeed after detached lease released, got %v", err)
			}
		})
	}
}

func TestFailedProbeOrDiscoverStillCountsActiveInFlightLeases(t *testing.T) {
	t.Parallel()

	t.Run("FailingProbeBridgeKeepsInFlightLeaseEnforced", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name     string
			capMB    int64
			modelMB  int
			reprobe  bool
			secondMB int
		}{
			{name: "TightCap600MBBuiltinBlocked", capMB: 600, modelMB: 600, reprobe: false, secondMB: 600},
			{name: "TightCap1000MBBuiltinBlocked", capMB: 1000, modelMB: 992, reprobe: false, secondMB: 600},
			{name: "Cap1000MBFailThenRecoverBridgeBlocked", capMB: 1000, modelMB: 600, reprobe: true, secondMB: 600},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				entered := make(chan struct{})
				release := make(chan struct{})
				var probeFail atomic.Bool

				details := []edgemodel.BridgeModelInfo{
					{ID: string(edgemodel.ModelTinyText05B), MemoryMB: tc.modelMB, Status: edgemodel.ModelStateReady},
					{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: tc.secondMB, Status: edgemodel.ModelStateReady},
				}
				bridge := newLifecycleTestBridge(tc.capMB, details)
				bridge.probeFn = func(_ context.Context) (edgemodel.ProbeResult, error) {
					if probeFail.Load() {
						return edgemodel.ProbeResult{Reachable: false, Backend: edgemodel.BackendLlamaCpp}, errors.New("probe failed")
					}
					return edgemodel.ProbeResult{
						Reachable:    true,
						Backend:      edgemodel.BackendLlamaCpp,
						Models:       []string{string(edgemodel.ModelTinyText05B), string(edgemodel.ModelEdgeChat15B)},
						ModelDetails: details,
					}, nil
				}
				bridge.loadFn = func(ctx context.Context, id edgemodel.ModelID) error {
					if id == edgemodel.ModelTinyText05B {
						close(entered)
						select {
						case <-release:
							return nil
						case <-ctx.Done():
							return ctx.Err()
						}
					}
					return nil
				}

				em := edgemodel.New(config.EdgeAIPreferences{
					Enabled:           true,
					Backend:           "auto",
					MaxMemoryMB:       int(tc.capMB),
					MinBatteryPercent: 20,
					ThermalGuard:      "balanced",
				})
				em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
					BatteryPercent:    95,
					AvailableMemoryMB: 4096,
					Thermal:           edgemodel.ThermalNominal,
				}})
				em.SetBridgeEngine(bridge)
				_ = em.ProbeBridge(context.Background())

				errCh := make(chan error, 1)
				go func() {
					errCh <- em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B)
				}()
				<-entered

				// Failing ProbeBridge flips bridgeReachable=false while the load is still executing.
				probeFail.Store(true)
				st := em.ProbeBridge(context.Background())
				if st.BridgeReachable {
					t.Fatalf("expected bridgeReachable=false after failing ProbeBridge, got %+v", st)
				}
				if got := em.ReservedMemoryBytes(); got != int64(tc.modelMB)*mb {
					t.Fatalf("expected ReservedMemoryBytes() == %d MB while unreachable, got %d", tc.modelMB, got)
				}

				if tc.reprobe {
					// Even if the bridge subsequently recovers while the first load is still blocked,
					// the retained lease must still block a second 600 MB model under the 1000 MB cap.
					probeFail.Store(false)
					st = em.ProbeBridge(context.Background())
					if !st.BridgeReachable {
						t.Fatalf("expected bridgeReachable=true after recovery probe, got %+v", st)
					}
				}

				if err := em.LoadModel(edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
					t.Fatalf("expected LoadModel(1.5B) rejected with ErrMemoryBudgetExceeded while first load is blocked, got %v", err)
				}

				close(release)
				loadErr := <-errCh
				if !tc.reprobe && !errors.Is(loadErr, context.Canceled) {
					t.Fatalf("expected blocked load on unreachable bridge to fail with context.Canceled, got %v", loadErr)
				}
				if tc.reprobe {
					if loadErr != nil {
						t.Fatalf("expected recovered bridge load to complete cleanly, got %v", loadErr)
					}
					if err := em.UnloadModel(edgemodel.ModelTinyText05B); err != nil {
						t.Fatalf("UnloadModel(0.5B): %v", err)
					}
				}
				if got := em.ReservedMemoryBytes(); got != 0 {
					t.Fatalf("expected ReservedMemoryBytes() == 0 after blocked load exited, got %d", got)
				}
				if err := em.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
					t.Fatalf("expected LoadModel(1.5B) to succeed after lease released, got %v", err)
				}
			})
		}
	})

	t.Run("FailingDiscoverBridgeKeepsInFlightLeaseEnforced", func(t *testing.T) {
		t.Parallel()
		deadSrv := httptest.NewServer(http.NotFoundHandler())
		deadURL := deadSrv.URL
		deadSrv.Close()

		for _, tc := range []struct {
			name    string
			capMB   int64
			modelMB int
		}{
			{name: "Cap600MB", capMB: 600, modelMB: 600},
			{name: "Cap1000MB", capMB: 1000, modelMB: 992},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				entered := make(chan struct{})
				release := make(chan struct{})

				bridge := newLifecycleTestBridge(tc.capMB, []edgemodel.BridgeModelInfo{
					{ID: string(edgemodel.ModelTinyText05B), MemoryMB: tc.modelMB, Status: edgemodel.ModelStateReady},
					{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
				})
				bridge.loadFn = func(ctx context.Context, _ edgemodel.ModelID) error {
					close(entered)
					select {
					case <-release:
						return nil
					case <-ctx.Done():
						return ctx.Err()
					}
				}

				em := edgemodel.New(config.EdgeAIPreferences{
					Enabled:           true,
					Backend:           "auto",
					MaxMemoryMB:       int(tc.capMB),
					MinBatteryPercent: 20,
					ThermalGuard:      "balanced",
				})
				em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
					BatteryPercent:    95,
					AvailableMemoryMB: 4096,
					Thermal:           edgemodel.ThermalNominal,
				}})
				em.SetBridgeEngine(bridge)
				_ = em.ProbeBridge(context.Background())

				errCh := make(chan error, 1)
				go func() {
					errCh <- em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B)
				}()
				<-entered

				st, err := em.DiscoverBridge(context.Background(), edgemodel.BridgeCandidate{
					Name:    "dead",
					Backend: edgemodel.BackendLlamaCpp,
					URL:     deadURL,
				})
				if err == nil || st.BridgeReachable {
					t.Fatalf("expected failing DiscoverBridge, got st=%+v err=%v", st, err)
				}
				if got := em.ReservedMemoryBytes(); got != int64(tc.modelMB)*mb {
					t.Fatalf("expected ReservedMemoryBytes() == %d MB after failing DiscoverBridge, got %d", tc.modelMB, got)
				}
				if err := em.LoadModel(edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
					t.Fatalf("expected builtin LoadModel(1.5B) rejected with ErrMemoryBudgetExceeded, got %v", err)
				}

				close(release)
				if err := <-errCh; !errors.Is(err, context.Canceled) {
					t.Fatalf("expected blocked load after failing DiscoverBridge to return context.Canceled, got %v", err)
				}
				if got := em.ReservedMemoryBytes(); got != 0 {
					t.Fatalf("expected ReservedMemoryBytes() == 0 after exit, got %d", got)
				}
				if err := em.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
					t.Fatalf("expected LoadModel(1.5B) to succeed after lease release, got %v", err)
				}
			})
		}
	})
}

func TestCrossGenerationSameModelIDNotDeduplicated(t *testing.T) {
	t.Parallel()
	const capMB = int64(1000)

	gen1Entered := make(chan struct{})
	releaseGen1 := make(chan struct{})
	gen1Bridge := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
		{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
	})
	gen1Bridge.loadFn = func(ctx context.Context, _ edgemodel.ModelID) error {
		close(gen1Entered)
		select {
		case <-releaseGen1:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}

	var gen2GenerateCalls atomic.Int64
	gen2Bridge := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
		{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
	})
	gen2Bridge.kind = edgemodel.BackendAppleFM
	gen2Bridge.generateFn = func(_ context.Context, _ edgemodel.TextRequest) (edgemodel.TextResponse, error) {
		gen2GenerateCalls.Add(1)
		return edgemodel.TextResponse{
			Text:    `{"title":"Gen2","cleaned_text":"Active.","tags":["edge"],"todos":[]}`,
			Backend: edgemodel.BackendAppleFM,
		}, nil
	}

	em := edgemodel.New(config.EdgeAIPreferences{
		Enabled:           true,
		Backend:           "auto",
		MaxMemoryMB:       int(capMB),
		MinBatteryPercent: 20,
		ThermalGuard:      "balanced",
	})
	em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
		BatteryPercent:    95,
		AvailableMemoryMB: 4096,
		Thermal:           edgemodel.ThermalNominal,
	}})
	em.SetBridgeEngine(gen1Bridge)
	_ = em.ProbeBridge(context.Background())

	// Start blocked 600 MB load of ModelTinyText05B on gen1.
	gen1ErrCh := make(chan error, 1)
	go func() {
		gen1ErrCh <- em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B)
	}()
	<-gen1Entered

	// Replace with gen2 advertising the SAME ModelTinyText05B (600 MB) under a 1000 MB cap.
	em.SetBridgeEngine(gen2Bridge)
	st := em.ProbeBridge(context.Background())
	if !st.BridgeReachable || st.ActiveBackend != edgemodel.BackendAppleFM {
		t.Fatalf("expected gen2 reachable on apple_fm, got %+v", st)
	}
	if got := em.ReservedMemoryBytes(); got != 600*mb {
		t.Fatalf("expected gen1 detached lease (600 MB) still reserved, got %d", got)
	}

	// Same ModelID across gen1 (600 MB) + gen2 (600 MB) = 1200 MB > 1000 MB cap:
	// must NOT be deduplicated across generations!
	if dec := em.EvaluateBudget(edgemodel.ModelTinyText05B); dec.Allowed || dec.ReasonCode != "memory_budget_exceeded" {
		t.Fatalf("expected EvaluateBudget(0.5B) rejected across generations (600+600 > 1000), got %+v", dec)
	}
	if err := em.LoadModel(edgemodel.ModelTinyText05B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
		t.Fatalf("expected gen2 LoadModel(0.5B) rejected while gen1 lease for 0.5B is active, got %v", err)
	}
	note, err := em.StructurePocketNote(context.Background(), "um check cross-gen budget")
	if err != nil {
		t.Fatalf("StructurePocketNote fallback: %v", err)
	}
	if note.Backend != edgemodel.BackendBuiltin || gen2GenerateCalls.Load() != 0 {
		t.Fatalf("expected gen2 bridge inference blocked while gen1 lease active, backend=%s calls=%d", note.Backend, gen2GenerateCalls.Load())
	}

	// Once gen1 exits and releases its lease, gen2's 600 MB load and inference succeed cleanly.
	close(releaseGen1)
	if err := <-gen1ErrCh; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected gen1 load superseded with context.Canceled, got %v", err)
	}
	if got := em.ReservedMemoryBytes(); got != 0 {
		t.Fatalf("expected ReservedMemoryBytes() == 0 after gen1 exited, got %d", got)
	}
	if got := em.ResidentMemoryBytes(); got != 0 {
		t.Fatalf("expected gen2 ResidentMemoryBytes() == 0 before gen2 load, got %d", got)
	}
	if err := em.LoadModel(edgemodel.ModelTinyText05B); err != nil {
		t.Fatalf("expected gen2 LoadModel(0.5B) to succeed after gen1 exited, got %v", err)
	}
	if got := em.ResidentMemoryBytes(); got != 600*mb {
		t.Fatalf("expected gen2 ResidentMemoryBytes() == 600 MB, got %d", got)
	}
	note, err = em.StructurePocketNote(context.Background(), "run on gen2")
	if err != nil || note.Backend != edgemodel.BackendAppleFM || gen2GenerateCalls.Load() != 1 {
		t.Fatalf("expected gen2 apple_fm inference after gen1 release, note=%+v calls=%d err=%v", note, gen2GenerateCalls.Load(), err)
	}
}

func TestBearerTokenValidationRejectsWhitespaceAndNonPrintableASCII(t *testing.T) {
	t.Parallel()
	const validToken = "secret-proc-token-42"

	var lastAuthHeader atomic.Value
	lastAuthHeader.Store("")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastAuthHeader.Store(r.Header.Get("Authorization"))
		if r.Header.Get("Authorization") != "Bearer "+validToken {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/v1/health":
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "backend": "llama_cpp"})
		case "/v1/models":
			_ = json.NewEncoder(w).Encode(map[string]any{"backend": "llama_cpp", "data": []map[string]any{{"id": string(edgemodel.ModelTinyText05B)}}})
		}
	}))
	defer srv.Close()

	invalidTokens := []struct {
		name  string
		token string
	}{
		{name: "InteriorASCIISpace", token: "abc def"},
		{name: "InteriorNBSP", token: "abc\u00a0def"},
		{name: "InteriorEmSpace", token: "abc\u2003def"},
		{name: "InteriorTab", token: "abc\tdef"},
		{name: "InteriorNewline", token: "abc\ndef"},
		{name: "InteriorCRLF", token: "abc\r\ndef"},
		{name: "WhitespaceOnlySpaces", token: "   "},
		{name: "LeadingSpace", token: " " + validToken},
		{name: "TrailingSpace", token: validToken + " "},
		{name: "NULByte", token: "abc\x00def"},
		{name: "DELByte", token: "abc\x7fdef"},
		{name: "NonASCIIUnicode", token: "tok-\u00e9-\u4e2d"},
	}

	em := edgemodel.New(config.EdgeAIPreferences{Enabled: true, Backend: "auto", BridgeURL: srv.URL})
	if err := em.SetBridgeBearerToken(validToken); err != nil {
		t.Fatalf("SetBridgeBearerToken(valid): %v", err)
	}

	for _, tc := range invalidTokens {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := edgemodel.NewLocalBridgeEngineWithToken(edgemodel.BackendLlamaCpp, srv.URL, tc.token); !errors.Is(err, edgemodel.ErrInvalidBridgeToken) {
				t.Fatalf("NewLocalBridgeEngineWithToken(%q): got %v, want ErrInvalidBridgeToken", tc.token, err)
			}
			if err := em.SetBridgeBearerToken(tc.token); !errors.Is(err, edgemodel.ErrInvalidBridgeToken) {
				t.Fatalf("SetBridgeBearerToken(%q): got %v, want ErrInvalidBridgeToken", tc.token, err)
			}
			if _, err := edgemodel.AutoDiscoverLocalBridge(context.Background(), edgemodel.BridgeCandidate{
				Name:        tc.name,
				Backend:     edgemodel.BackendLlamaCpp,
				URL:         srv.URL,
				BearerToken: tc.token,
			}); !errors.Is(err, edgemodel.ErrInvalidBridgeToken) {
				t.Fatalf("AutoDiscoverLocalBridge(%q): got %v, want ErrInvalidBridgeToken", tc.token, err)
			}
		})
	}

	// Rejected SetBridgeBearerToken calls must preserve the previously valid token.
	st := em.ProbeBridge(context.Background())
	if !st.BridgeReachable {
		t.Fatalf("expected previously configured valid token preserved after rejected updates, got %+v", st)
	}

	// Valid printable ASCII tokens (RFC 6750 b64token, JWT, etc.) and empty clear token succeed.
	validTokens := []string{
		"",
		validToken,
		"AbC09_-.~+/==",
		"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.signature_val",
	}
	for _, tok := range validTokens {
		eng, err := edgemodel.NewLocalBridgeEngineWithToken(edgemodel.BackendLlamaCpp, srv.URL, tok)
		if err != nil {
			t.Fatalf("NewLocalBridgeEngineWithToken(%q) failed unexpectedly: %v", tok, err)
		}
		eng.Close()
	}

	// Empty token clears authentication cleanly.
	if err := em.SetBridgeBearerToken(""); err != nil {
		t.Fatalf("SetBridgeBearerToken(empty clear): %v", err)
	}
	st = em.ProbeBridge(context.Background())
	if st.BridgeReachable || lastAuthHeader.Load().(string) != "" {
		t.Fatalf("expected empty token to clear Authorization header, got reachable=%v auth=%q", st.BridgeReachable, lastAuthHeader.Load())
	}

	// LocalBridgeEngine.SetBearerToken fails closed on malformed interior whitespace.
	eng, err := edgemodel.NewLocalBridgeEngineWithToken(edgemodel.BackendLlamaCpp, srv.URL, validToken)
	if err != nil {
		t.Fatalf("NewLocalBridgeEngineWithToken: %v", err)
	}
	defer eng.Close()
	eng.SetBearerToken("abc def")
	if _, err := eng.Probe(context.Background()); !errors.Is(err, edgemodel.ErrBridgeUnauthorized) {
		t.Fatalf("expected malformed SetBearerToken to fail closed (clear token -> 401), got %v", err)
	}
	if got := lastAuthHeader.Load().(string); got != "" {
		t.Fatalf("malformed token must not be sent on wire, got Authorization=%q", got)
	}
}

func TestValidateLoopbackBridgeURLRejectsExplicitEmptyPorts(t *testing.T) {
	t.Parallel()
	rejected := []string{
		"http://127.0.0.1:",
		"https://127.0.0.1:",
		"http://127.0.0.1:/",
		"http://127.0.0.1:/v1",
		"http://[::1]:",
		"https://[::1]:",
		"http://[::1]:/",
		"http://[::1]:/v1",
		"http://localhost:",
		"http://localhost:/",
		"http://localhost:/v1",
		"http://127.0.0.1:0",
		"http://[::1]:0",
		"http://localhost:0",
		"http://127.0.0.1:65536",
		"http://[::1]:70000",
	}
	for _, raw := range rejected {
		if got, err := edgemodel.ValidateLoopbackBridgeURL(raw); !errors.Is(err, edgemodel.ErrBridgeNotLoopback) {
			t.Fatalf("ValidateLoopbackBridgeURL(%q) = (%q, %v), want ErrBridgeNotLoopback", raw, got, err)
		}
	}

	accepted := []struct {
		raw  string
		want string
	}{
		{raw: "", want: ""},
		{raw: "http://127.0.0.1", want: "http://127.0.0.1"},
		{raw: "http://127.0.0.1/", want: "http://127.0.0.1"},
		{raw: "https://127.0.0.1:11435", want: "https://127.0.0.1:11435"},
		{raw: "http://[::1]", want: "http://[::1]"},
		{raw: "http://[::1]/", want: "http://[::1]"},
		{raw: "http://[::1]:11435", want: "http://[::1]:11435"},
		{raw: "http://localhost", want: "http://localhost"},
		{raw: "http://localhost/", want: "http://localhost"},
		{raw: "http://localhost:11435", want: "http://localhost:11435"},
	}
	for _, tc := range accepted {
		got, err := edgemodel.ValidateLoopbackBridgeURL(tc.raw)
		if err != nil || got != tc.want {
			t.Fatalf("ValidateLoopbackBridgeURL(%q) = (%q, %v), want (%q, nil)", tc.raw, got, err, tc.want)
		}
	}
}

type nonComparableMockBridge struct {
	models []string
}

func (b nonComparableMockBridge) Name() edgemodel.BackendKind { return edgemodel.BackendLlamaCpp }
func (b nonComparableMockBridge) Probe(_ context.Context) (edgemodel.ProbeResult, error) {
	return edgemodel.ProbeResult{
		Reachable: true,
		Backend:   edgemodel.BackendLlamaCpp,
		Models:    append([]string(nil), b.models...),
	}, nil
}
func (b nonComparableMockBridge) GenerateText(_ context.Context, _ edgemodel.TextRequest) (edgemodel.TextResponse, error) {
	return edgemodel.TextResponse{Text: `{"title":"OK","cleaned_text":"ok"}`, Backend: edgemodel.BackendLlamaCpp}, nil
}
func (b nonComparableMockBridge) Embed(_ context.Context, texts []string) ([][]float32, error) {
	out := make([][]float32, len(texts))
	for i := range out {
		out[i] = []float32{1, 0}
	}
	return out, nil
}
func (b nonComparableMockBridge) LoadModel(_ context.Context, _ edgemodel.ModelID) error { return nil }
func (b nonComparableMockBridge) UnloadModel(_ context.Context, _ edgemodel.ModelID) error {
	return nil
}

func TestABARollbackSkipsUnloadWhenSameEngineReattached(t *testing.T) {
	t.Parallel()
	gen1Entered := make(chan struct{})
	releaseGen1 := make(chan struct{})
	var loadSeq atomic.Int64
	var unloadCalls atomic.Int64

	engineA := newLifecycleTestBridge(1500, []edgemodel.BridgeModelInfo{
		{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
	})
	engineA.kind = edgemodel.BackendAppleFM
	engineA.loadFn = func(ctx context.Context, _ edgemodel.ModelID) error {
		if loadSeq.Add(1) == 1 {
			close(gen1Entered)
			select {
			case <-releaseGen1:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		return nil
	}
	engineA.unloadFn = func(_ context.Context, _ edgemodel.ModelID) error {
		unloadCalls.Add(1)
		return nil
	}
	engineA.generateFn = func(_ context.Context, _ edgemodel.TextRequest) (edgemodel.TextResponse, error) {
		return edgemodel.TextResponse{
			Text:    `{"title":"Gen3 Alive","cleaned_text":"Intact.","tags":["aba"],"todos":[]}`,
			Backend: edgemodel.BackendAppleFM,
		}, nil
	}

	engineB := newLifecycleTestBridge(1500, []edgemodel.BridgeModelInfo{
		{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
	})
	engineB.kind = edgemodel.BackendLiteRT

	em := edgemodel.New(config.EdgeAIPreferences{
		Enabled:           true,
		Backend:           "auto",
		MaxMemoryMB:       1500,
		MinBatteryPercent: 20,
		ThermalGuard:      "balanced",
	})
	em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
		BatteryPercent:    95,
		AvailableMemoryMB: 4096,
		Thermal:           edgemodel.ThermalNominal,
	}})
	em.SetBridgeEngine(engineA)
	_ = em.ProbeBridge(context.Background())

	// 1. Start blocked gen1 load on engineA.
	gen1ErrCh := make(chan error, 1)
	go func() {
		gen1ErrCh <- em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B)
	}()
	<-gen1Entered

	// 2. ABA replace: A (gen1) -> B (gen2) -> A (gen3), then load ModelTinyText05B on gen3.
	em.SetBridgeEngine(engineB)
	em.SetBridgeEngine(engineA)
	st := em.ProbeBridge(context.Background())
	if !st.BridgeReachable || st.ActiveBackend != edgemodel.BackendAppleFM {
		t.Fatalf("expected gen3 engineA reachable, got %+v", st)
	}
	if err := em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B); err != nil {
		t.Fatalf("gen3 LoadModelContext failed: %v", err)
	}
	if got := em.ResidentMemoryBytes(); got != 600*mb {
		t.Fatalf("expected gen3 ResidentMemoryBytes() == 600 MB, got %d", got)
	}

	// 3. Unblock gen1 load: it must refuse to commit AND MUST NOT call engineA.UnloadModel.
	close(releaseGen1)
	if err := <-gen1ErrCh; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected stale gen1 load to fail with context.Canceled, got %v", err)
	}
	if got := unloadCalls.Load(); got != 0 {
		t.Fatalf("stale gen1 rollback must NOT call UnloadModel on reattached engineA, got %d call(s)", got)
	}
	if got := em.ReservedMemoryBytes(); got != 0 {
		t.Fatalf("expected ReservedMemoryBytes() == 0 after gen1 exited, got %d", got)
	}
	if got := em.ResidentMemoryBytes(); got != 600*mb {
		t.Fatalf("expected gen3 ResidentMemoryBytes() intact at 600 MB, got %d", got)
	}
	if p := findProfile(t, em.Status().Models, edgemodel.ModelTinyText05B); p.State != edgemodel.ModelStateLoaded {
		t.Fatalf("expected gen3 model to stay loaded, got %+v", p)
	}
	note, err := em.StructurePocketNote(context.Background(), "verify gen3 inference stays intact")
	if err != nil || note.Backend != edgemodel.BackendAppleFM || note.Title != "Gen3 Alive" {
		t.Fatalf("expected gen3 inference intact on engineA, got note=%+v err=%v", note, err)
	}
}

func TestABAMidFlightDetachedRollbackBarrierSerializesReattachedLoadAndInference(t *testing.T) {
	t.Parallel()
	const capMB = int64(600)

	gen1LoadEntered := make(chan struct{})
	releaseGen1Load := make(chan struct{})
	gen1UnloadEntered := make(chan struct{})
	releaseGen1Unload := make(chan struct{})

	var (
		loadCount      atomic.Int64
		unloadFinished atomic.Bool
		gen3LoadOrder  atomic.Bool
		gen3GenOrder   atomic.Bool
		gen3GenCalls   atomic.Int64
	)

	engineA := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
		{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
	})
	engineA.kind = edgemodel.BackendAppleFM
	engineA.loadFn = func(ctx context.Context, _ edgemodel.ModelID) error {
		n := loadCount.Add(1)
		if n == 1 {
			close(gen1LoadEntered)
			select {
			case <-releaseGen1Load:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		// Gen3 LoadModel MUST only execute strictly after gen1's UnloadModel finishes.
		gen3LoadOrder.Store(unloadFinished.Load())
		return nil
	}
	engineA.unloadFn = func(ctx context.Context, _ edgemodel.ModelID) error {
		close(gen1UnloadEntered)
		select {
		case <-releaseGen1Unload:
			unloadFinished.Store(true)
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	engineA.generateFn = func(_ context.Context, _ edgemodel.TextRequest) (edgemodel.TextResponse, error) {
		gen3GenCalls.Add(1)
		gen3GenOrder.Store(unloadFinished.Load())
		return edgemodel.TextResponse{
			Text:    `{"title":"After Barrier","cleaned_text":"Ordered.","tags":["aba"],"todos":[]}`,
			Backend: edgemodel.BackendAppleFM,
		}, nil
	}

	engineB := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
		{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
	})
	engineB.kind = edgemodel.BackendLiteRT

	em := edgemodel.New(config.EdgeAIPreferences{
		Enabled:           true,
		Backend:           "auto",
		MaxMemoryMB:       int(capMB),
		MinBatteryPercent: 20,
		ThermalGuard:      "balanced",
	})
	em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
		BatteryPercent:    95,
		AvailableMemoryMB: 4096,
		Thermal:           edgemodel.ThermalNominal,
	}})
	em.SetBridgeEngine(engineA)
	_ = em.ProbeBridge(context.Background())

	// 1. Start blocked gen1 load on engineA.
	gen1ErrCh := make(chan error, 1)
	go func() {
		gen1ErrCh <- em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B)
	}()
	<-gen1LoadEntered

	// 2. Detach engineA -> engineB, then unblock gen1 load so gen1 enters engineA.UnloadModel.
	em.SetBridgeEngine(engineB)
	close(releaseGen1Load)
	<-gen1UnloadEntered

	// 3. Reattach engineA (gen3) WHILE gen1's engineA.UnloadModel is still blocked!
	// Neither SetBridgeEngine nor ProbeBridge may deadlock.
	em.SetBridgeEngine(engineA)
	st := em.ProbeBridge(context.Background())
	if !st.BridgeReachable || st.ActiveBackend != edgemodel.BackendAppleFM {
		t.Fatalf("expected gen3 engineA reachable while unload is in flight, got %+v", st)
	}

	// 4. Context cancellation while waiting on the unload barrier returns ctx.Err() with 0 leaked lease.
	cancelCtx, cancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
	defer cancel()
	if err := em.LoadModelContext(cancelCtx, edgemodel.ModelTinyText05B); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded while waiting on active unload barrier, got %v", err)
	}
	if loadCount.Load() != 1 {
		t.Fatalf("cancelled waiter must not invoke gen3 LoadModel before unload finishes, loadCount=%d", loadCount.Load())
	}
	if got := em.ReservedMemoryBytes(); got != 600*mb {
		t.Fatalf("expected only gen1 lease (600 MB) reserved after waiter cancelled, got %d", got)
	}

	// 5. Start gen3 LoadModelContext AND gen3 inference concurrently while gen1 unload is still blocked.
	gen3LoadErrCh := make(chan error, 1)
	go func() {
		gen3LoadErrCh <- em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B)
	}()
	gen3NoteCh := make(chan edgemodel.StructuredPocketNote, 1)
	go func() {
		note, _ := em.StructurePocketNote(context.Background(), "um serialize after unload barrier")
		gen3NoteCh <- note
	}()

	// Give both gen3 callers time to hit the unload barrier and verify neither enters engineA early.
	time.Sleep(25 * time.Millisecond)
	if loadCount.Load() != 1 {
		t.Fatalf("gen3 LoadModel ran before gen1 UnloadModel finished, loadCount=%d", loadCount.Load())
	}
	if gen3GenCalls.Load() != 0 {
		t.Fatalf("gen3 GenerateText ran before gen1 UnloadModel finished, genCalls=%d", gen3GenCalls.Load())
	}

	// 6. Release gen1's engineA.UnloadModel -> barrier wakes gen3 strictly after lease release + unload finish.
	close(releaseGen1Unload)

	if err := <-gen1ErrCh; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected detached gen1 load to return context.Canceled, got %v", err)
	}
	if err := <-gen3LoadErrCh; err != nil {
		t.Fatalf("expected gen3 LoadModelContext to succeed after barrier + lease release under 600 MB cap, got %v", err)
	}
	note := <-gen3NoteCh
	if note.Backend != edgemodel.BackendAppleFM || note.Title != "After Barrier" {
		t.Fatalf("expected gen3 inference to run on apple_fm after barrier, got %+v", note)
	}
	if !gen3LoadOrder.Load() {
		t.Fatal("strict happens-before violated: gen3 LoadModel observed unloadFinished=false")
	}
	if !gen3GenOrder.Load() {
		t.Fatal("strict happens-before violated: gen3 GenerateText observed unloadFinished=false")
	}
	if got := em.ResidentMemoryBytes(); got != 600*mb {
		t.Fatalf("expected gen3 ResidentMemoryBytes() == 600 MB, got %d", got)
	}
	if got := em.ReservedMemoryBytes(); got != 0 {
		t.Fatalf("expected ReservedMemoryBytes() == 0 with zero leaked leases, got %d", got)
	}
}

func TestABAUnloadModelAndUnloadAllNeverEvictOrRaceReattachedGen3(t *testing.T) {
	t.Parallel()

	t.Run("UnloadModelContextMidFlightABASerializesGen3", func(t *testing.T) {
		t.Parallel()
		unloadEntered := make(chan struct{})
		releaseUnload := make(chan struct{})
		var (
			unloadDone    atomic.Bool
			loadSeq       atomic.Int64
			gen3LoadOrder atomic.Bool
			gen3GenOrder  atomic.Bool
			gen3GenCalls  atomic.Int64
		)

		engineA := newLifecycleTestBridge(1000, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		engineA.kind = edgemodel.BackendAppleFM
		engineA.loadFn = func(_ context.Context, _ edgemodel.ModelID) error {
			if loadSeq.Add(1) >= 2 {
				gen3LoadOrder.Store(unloadDone.Load())
			}
			return nil
		}
		engineA.unloadFn = func(ctx context.Context, _ edgemodel.ModelID) error {
			close(unloadEntered)
			select {
			case <-releaseUnload:
				unloadDone.Store(true)
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		engineA.generateFn = func(_ context.Context, _ edgemodel.TextRequest) (edgemodel.TextResponse, error) {
			gen3GenCalls.Add(1)
			gen3GenOrder.Store(unloadDone.Load())
			return edgemodel.TextResponse{
				Text:    `{"title":"Post Unload","cleaned_text":"Safe.","tags":["aba"],"todos":[]}`,
				Backend: edgemodel.BackendAppleFM,
			}, nil
		}

		engineB := newLifecycleTestBridge(1000, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		engineB.kind = edgemodel.BackendLiteRT

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       1000,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(engineA)
		_ = em.ProbeBridge(context.Background())

		if err := em.LoadModel(edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("gen1 LoadModel: %v", err)
		}

		// Start gen1 UnloadModelContext and hold it inside engineA.UnloadModel.
		gen1UnloadErrCh := make(chan error, 1)
		go func() {
			gen1UnloadErrCh <- em.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-unloadEntered

		// ABA: A (gen1) -> B (gen2) -> A (gen3).
		em.SetBridgeEngine(engineB)
		em.SetBridgeEngine(engineA)
		_ = em.ProbeBridge(context.Background())

		// Start gen3 LoadModelContext + inference while gen1's UnloadModel is blocked.
		gen3LoadErrCh := make(chan error, 1)
		go func() {
			gen3LoadErrCh <- em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		gen3NoteCh := make(chan edgemodel.StructuredPocketNote, 1)
		go func() {
			note, _ := em.StructurePocketNote(context.Background(), "um run after gen1 unload")
			gen3NoteCh <- note
		}()

		time.Sleep(25 * time.Millisecond)
		if loadSeq.Load() != 1 || gen3GenCalls.Load() != 0 {
			t.Fatalf("gen3 raced active gen1 UnloadModel: loadSeq=%d genCalls=%d", loadSeq.Load(), gen3GenCalls.Load())
		}

		close(releaseUnload)
		if err := <-gen1UnloadErrCh; err != nil {
			t.Fatalf("gen1 UnloadModelContext: %v", err)
		}
		if err := <-gen3LoadErrCh; err != nil {
			t.Fatalf("gen3 LoadModelContext: %v", err)
		}
		note := <-gen3NoteCh
		if note.Backend != edgemodel.BackendAppleFM || !gen3LoadOrder.Load() || !gen3GenOrder.Load() {
			t.Fatalf("expected strict post-unload ordering for gen3, note=%+v loadOrder=%v genOrder=%v",
				note, gen3LoadOrder.Load(), gen3GenOrder.Load())
		}
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("expected gen3 ResidentMemoryBytes() == 600 MB, got %d", got)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected ReservedMemoryBytes() == 0, got %d", got)
		}
	})

	t.Run("UnloadAllContextStopsBeforeEvictingReattachedGen3Models", func(t *testing.T) {
		t.Parallel()
		firstUnloadEntered := make(chan struct{})
		releaseFirstUnload := make(chan struct{})
		var (
			firstUnloadOnce     sync.Once
			edgeChatUnloadCalls atomic.Int64
			gen3AnswerCalls     atomic.Int64
		)

		engineA := newLifecycleTestBridge(1000, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 400, Status: edgemodel.ModelStateReady},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 400, Status: edgemodel.ModelStateReady},
		})
		engineA.kind = edgemodel.BackendAppleFM
		engineA.unloadFn = func(ctx context.Context, id edgemodel.ModelID) error {
			if id == edgemodel.ModelTinyText05B {
				firstUnloadOnce.Do(func() { close(firstUnloadEntered) })
				select {
				case <-releaseFirstUnload:
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			if id == edgemodel.ModelEdgeChat15B {
				edgeChatUnloadCalls.Add(1)
			}
			return nil
		}
		engineA.generateFn = func(_ context.Context, req edgemodel.TextRequest) (edgemodel.TextResponse, error) {
			if req.Model == edgemodel.ModelEdgeChat15B {
				gen3AnswerCalls.Add(1)
				return edgemodel.TextResponse{Text: "Gen3 grounded answer [1].", Backend: edgemodel.BackendAppleFM}, nil
			}
			return edgemodel.TextResponse{Text: `{"title":"OK","cleaned_text":"ok"}`, Backend: edgemodel.BackendAppleFM}, nil
		}

		engineB := newLifecycleTestBridge(1000, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 400, Status: edgemodel.ModelStateReady},
		})
		engineB.kind = edgemodel.BackendLiteRT

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       1000,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(engineA)
		_ = em.ProbeBridge(context.Background())

		if err := em.LoadModel(edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("gen1 LoadModel(0.5B): %v", err)
		}
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
			t.Fatalf("gen1 LoadModel(1.5B): %v", err)
		}

		// Start gen1 UnloadAllContext; it blocks on the first model (ModelTinyText05B).
		unloadAllErrCh := make(chan error, 1)
		go func() {
			unloadAllErrCh <- em.UnloadAllContext(context.Background())
		}()
		<-firstUnloadEntered

		// ABA replace: A (gen1) -> B (gen2) -> A (gen3), then load ModelEdgeChat15B on gen3.
		em.SetBridgeEngine(engineB)
		em.SetBridgeEngine(engineA)
		_ = em.ProbeBridge(context.Background())
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
			t.Fatalf("gen3 LoadModel(1.5B): %v", err)
		}

		// Release gen1's first unload: UnloadAllContext MUST detect bridgeGen changed and
		// stop before calling engineA.UnloadModel(ModelEdgeChat15B)!
		close(releaseFirstUnload)
		if err := <-unloadAllErrCh; err != nil {
			t.Fatalf("gen1 UnloadAllContext: %v", err)
		}

		if got := edgeChatUnloadCalls.Load(); got != 0 {
			t.Fatalf("stale gen1 UnloadAllContext evicted gen3 ModelEdgeChat15B (%d calls)", got)
		}
		if p := findProfile(t, em.Status().Models, edgemodel.ModelEdgeChat15B); p.State != edgemodel.ModelStateLoaded {
			t.Fatalf("expected gen3 ModelEdgeChat15B to remain loaded, got %+v", p)
		}
		if got := em.ResidentMemoryBytes(); got != 400*mb {
			t.Fatalf("expected gen3 ResidentMemoryBytes() == 400 MB, got %d", got)
		}
		ans, err := em.AnswerOfflineEmergency(context.Background(), "Release date?", []edgemodel.GroundingItem{
			{SourceType: "memory", SourceID: "m1", Title: "Release", Snippet: "Ships Friday"},
		})
		if err != nil || ans.Backend != edgemodel.BackendAppleFM || gen3AnswerCalls.Load() != 1 {
			t.Fatalf("expected gen3 inference intact on apple_fm, ans=%+v calls=%d err=%v", ans, gen3AnswerCalls.Load(), err)
		}
	})

	t.Run("NonComparableEngineMockNeverPanics", func(t *testing.T) {
		t.Parallel()
		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:     true,
			Backend:     "auto",
			MaxMemoryMB: 1024,
		})
		m1 := nonComparableMockBridge{models: []string{string(edgemodel.ModelTinyText05B)}}
		m2 := nonComparableMockBridge{models: []string{string(edgemodel.ModelTinyText05B)}}
		em.SetBridgeEngine(m1)
		_ = em.ProbeBridge(context.Background())
		em.SetBridgeEngine(m2)
		_ = em.ProbeBridge(context.Background())
		if err := em.LoadModel(edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("LoadModel on non-comparable mock: %v", err)
		}
		if err := em.UnloadModel(edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("UnloadModel on non-comparable mock: %v", err)
		}
		if err := em.Close(); err != nil {
			t.Fatalf("Close on non-comparable mock: %v", err)
		}
	})
}

func TestLoadRollbackAndConcurrentUnloadsNeverInvokeDuplicateUnloadModel(t *testing.T) {
	t.Parallel()

	t.Run("SameGenLoadRollbackRespectsActiveUnloadBarrier", func(t *testing.T) {
		t.Parallel()
		load1Entered := make(chan struct{})
		releaseLoad1 := make(chan struct{})
		unloadEntered := make(chan struct{})
		releaseUnload := make(chan struct{})

		var (
			loadSeq              atomic.Int64
			activeUnloads        atomic.Int64
			maxConcurrentUnloads atomic.Int64
			totalUnloadCalls     atomic.Int64
			unloadFinished       atomic.Bool
			load2AfterUnload     atomic.Bool
		)

		bridge := newLifecycleTestBridge(1000, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridge.kind = edgemodel.BackendAppleFM
		bridge.loadFn = func(ctx context.Context, _ edgemodel.ModelID) error {
			n := loadSeq.Add(1)
			if n == 1 {
				close(load1Entered)
				select {
				case <-releaseLoad1:
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			load2AfterUnload.Store(unloadFinished.Load())
			return nil
		}
		bridge.unloadFn = func(ctx context.Context, _ edgemodel.ModelID) error {
			totalUnloadCalls.Add(1)
			cur := activeUnloads.Add(1)
			for {
				prev := maxConcurrentUnloads.Load()
				if cur <= prev || maxConcurrentUnloads.CompareAndSwap(prev, cur) {
					break
				}
			}
			defer activeUnloads.Add(-1)

			if totalUnloadCalls.Load() == 1 {
				close(unloadEntered)
				select {
				case <-releaseUnload:
					unloadFinished.Store(true)
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			return nil
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       1000,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(bridge)
		_ = em.ProbeBridge(context.Background())

		// 1. Start blocked gen-A LoadModelContext(ModelTinyText05B).
		load1ErrCh := make(chan error, 1)
		go func() {
			load1ErrCh <- em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-load1Entered

		// 2. Concurrently start UnloadModelContext(ModelTinyText05B) in the same generation
		// and hold it inside bridge.UnloadModel.
		unloadErrCh := make(chan error, 1)
		go func() {
			unloadErrCh <- em.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-unloadEntered

		// 3. Unblock load1: rollback must observe the active unload barrier, release its
		// lease cleanly, and NEVER invoke a duplicate concurrent UnloadModel.
		close(releaseLoad1)
		if err := <-load1ErrCh; !errors.Is(err, context.Canceled) {
			t.Fatalf("expected load1 superseded with context.Canceled, got %v", err)
		}
		if got := maxConcurrentUnloads.Load(); got != 1 {
			t.Fatalf("expected maxConcurrentUnloads == 1, got %d", got)
		}
		if got := totalUnloadCalls.Load(); got != 1 {
			t.Fatalf("rollback must not invoke a duplicate UnloadModel, totalUnloadCalls=%d", got)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected rollback lease released cleanly (ReservedMemoryBytes == 0), got %d", got)
		}

		// 4. Subsequent LoadModelContext must still wait on the existing UnloadModelContext barrier.
		load2ErrCh := make(chan error, 1)
		go func() {
			load2ErrCh <- em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		time.Sleep(25 * time.Millisecond)
		if loadSeq.Load() != 1 {
			t.Fatalf("subsequent LoadModelContext entered LoadModel before active UnloadModel finished (loadSeq=%d)", loadSeq.Load())
		}

		// 5. Release the existing UnloadModel: subsequent LoadModelContext runs strictly after it.
		close(releaseUnload)
		if err := <-unloadErrCh; err != nil {
			t.Fatalf("UnloadModelContext: %v", err)
		}
		if err := <-load2ErrCh; err != nil {
			t.Fatalf("subsequent LoadModelContext: %v", err)
		}
		if !load2AfterUnload.Load() {
			t.Fatal("strict happens-before violated: load2 ran before active UnloadModel completed")
		}
		if got := maxConcurrentUnloads.Load(); got != 1 || totalUnloadCalls.Load() != 1 {
			t.Fatalf("unexpected unload counts: maxConcurrent=%d total=%d", maxConcurrentUnloads.Load(), totalUnloadCalls.Load())
		}
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("expected ResidentMemoryBytes() == 600 MB after load2, got %d", got)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected ReservedMemoryBytes() == 0, got %d", got)
		}
	})

	t.Run("ConcurrentUnloadModelAndUnloadAllSerializeWithoutDuplicateCalls", func(t *testing.T) {
		t.Parallel()

		// Subcase A: First unload succeeds -> concurrent UnloadModelContext & UnloadAllContext
		// wait on the active barrier and complete without firing duplicate UnloadModel calls.
		unloadEntered := make(chan struct{})
		releaseUnload := make(chan struct{})
		var (
			activeUnloads        atomic.Int64
			maxConcurrentUnloads atomic.Int64
			totalUnloadCalls     atomic.Int64
		)

		bridge := newLifecycleTestBridge(1000, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridge.kind = edgemodel.BackendAppleFM
		bridge.unloadFn = func(ctx context.Context, _ edgemodel.ModelID) error {
			totalUnloadCalls.Add(1)
			cur := activeUnloads.Add(1)
			for {
				prev := maxConcurrentUnloads.Load()
				if cur <= prev || maxConcurrentUnloads.CompareAndSwap(prev, cur) {
					break
				}
			}
			defer activeUnloads.Add(-1)

			if totalUnloadCalls.Load() == 1 {
				close(unloadEntered)
				select {
				case <-releaseUnload:
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			return nil
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       1000,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(bridge)
		_ = em.ProbeBridge(context.Background())

		if err := em.LoadModel(edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("LoadModel: %v", err)
		}

		u1ErrCh := make(chan error, 1)
		go func() {
			u1ErrCh <- em.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-unloadEntered

		// Waiter with tight timeout cancels cleanly while barrier is active.
		shortCtx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		defer cancel()
		if err := em.UnloadModelContext(shortCtx, edgemodel.ModelTinyText05B); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected DeadlineExceeded for cancelled concurrent UnloadModelContext, got %v", err)
		}

		// Launch concurrent second UnloadModelContext and UnloadAllContext.
		u2ErrCh := make(chan error, 1)
		uAllErrCh := make(chan error, 1)
		go func() {
			u2ErrCh <- em.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		go func() {
			uAllErrCh <- em.UnloadAllContext(context.Background())
		}()

		time.Sleep(20 * time.Millisecond)
		if got := maxConcurrentUnloads.Load(); got != 1 {
			t.Fatalf("concurrent UnloadModel calls detected: maxConcurrent=%d", got)
		}
		select {
		case err := <-u2ErrCh:
			t.Fatalf("u2 UnloadModelContext returned before active unload completed (err=%v)", err)
		case err := <-uAllErrCh:
			t.Fatalf("uAll UnloadAllContext returned before active unload completed (err=%v)", err)
		default:
		}

		close(releaseUnload)
		if err := <-u1ErrCh; err != nil {
			t.Fatalf("u1 UnloadModelContext: %v", err)
		}
		if err := <-u2ErrCh; err != nil {
			t.Fatalf("u2 UnloadModelContext: %v", err)
		}
		if err := <-uAllErrCh; err != nil {
			t.Fatalf("uAll UnloadAllContext: %v", err)
		}
		if got := maxConcurrentUnloads.Load(); got != 1 || totalUnloadCalls.Load() != 1 {
			t.Fatalf("expected single serialized unload, maxConcurrent=%d total=%d", maxConcurrentUnloads.Load(), totalUnloadCalls.Load())
		}

		// Subcase B: First unload fails -> waiting second unload retries strictly sequentially
		// after the first finishes (maxConcurrentUnloads still == 1, total calls == 2).
		failEntered := make(chan struct{})
		releaseFail := make(chan struct{})
		var (
			failActive atomic.Int64
			failMax    atomic.Int64
			failTotal  atomic.Int64
		)
		bridge2 := newLifecycleTestBridge(1000, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridge2.unloadFn = func(_ context.Context, _ edgemodel.ModelID) error {
			n := failTotal.Add(1)
			cur := failActive.Add(1)
			for {
				prev := failMax.Load()
				if cur <= prev || failMax.CompareAndSwap(prev, cur) {
					break
				}
			}
			defer failActive.Add(-1)

			if n == 1 {
				close(failEntered)
				<-releaseFail
				return errors.New("transient unload error")
			}
			return nil
		}

		em2 := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       1000,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em2.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em2.SetBridgeEngine(bridge2)
		_ = em2.ProbeBridge(context.Background())
		if err := em2.LoadModel(edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("em2 LoadModel: %v", err)
		}

		firstErrCh := make(chan error, 1)
		go func() {
			firstErrCh <- em2.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-failEntered

		secondErrCh := make(chan error, 1)
		go func() {
			secondErrCh <- em2.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		time.Sleep(20 * time.Millisecond)
		if failMax.Load() != 1 || failTotal.Load() != 1 {
			t.Fatalf("second unload ran concurrently with failing first unload: max=%d total=%d", failMax.Load(), failTotal.Load())
		}

		close(releaseFail)
		if err := <-firstErrCh; err == nil {
			t.Fatal("expected first unload to return transient error")
		}
		if err := <-secondErrCh; err != nil {
			t.Fatalf("expected second unload retry to succeed sequentially, got %v", err)
		}
		if failMax.Load() != 1 || failTotal.Load() != 2 {
			t.Fatalf("expected sequential retry (max=1, total=2), got max=%d total=%d", failMax.Load(), failTotal.Load())
		}
	})
}

func TestRollbackUnloadWithConcurrentProbeBridgeNeverSticksBridgeResident(t *testing.T) {
	t.Parallel()
	const capMB = int64(1000)

	t.Run("ProbeCompletesDuringRollbackUnload", func(t *testing.T) {
		t.Parallel()
		loadEntered := make(chan struct{})
		releaseLoad := make(chan struct{})
		unloadEntered := make(chan struct{})
		releaseUnload := make(chan struct{})
		var reportLoaded atomic.Bool

		bridge := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridge.kind = edgemodel.BackendAppleFM
		bridge.probeFn = func(_ context.Context) (edgemodel.ProbeResult, error) {
			st := edgemodel.ModelStateReady
			var loaded []string
			if reportLoaded.Load() {
				st = edgemodel.ModelStateLoaded
				loaded = []string{string(edgemodel.ModelTinyText05B)}
			}
			return edgemodel.ProbeResult{
				Reachable: true,
				Backend:   edgemodel.BackendAppleFM,
				Models:    []string{string(edgemodel.ModelTinyText05B), string(edgemodel.ModelEdgeChat15B)},
				ModelDetails: []edgemodel.BridgeModelInfo{
					{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: st},
					{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
				},
				Health: &edgemodel.BridgeHealth{
					Status:       "ok",
					Backend:      edgemodel.BackendAppleFM,
					ThermalState: edgemodel.ThermalNominal,
					LoadedModels: loaded,
				},
			}, nil
		}
		bridge.loadFn = func(_ context.Context, id edgemodel.ModelID) error {
			if id == edgemodel.ModelTinyText05B {
				close(loadEntered)
				<-releaseLoad
			}
			return nil
		}
		bridge.unloadFn = func(ctx context.Context, id edgemodel.ModelID) error {
			if id == edgemodel.ModelTinyText05B {
				close(unloadEntered)
				select {
				case <-releaseUnload:
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			return nil
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       int(capMB),
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(bridge)
		_ = em.ProbeBridge(context.Background())

		// 1. Start LoadModelContext, cancel its context while blocked in LoadModel, then let it enter rollback UnloadModel.
		loadCtx, cancelLoad := context.WithCancel(context.Background())
		loadErrCh := make(chan error, 1)
		go func() {
			loadErrCh <- em.LoadModelContext(loadCtx, edgemodel.ModelTinyText05B)
		}()
		<-loadEntered
		cancelLoad()
		close(releaseLoad)
		<-unloadEntered

		// 2. While rollback UnloadModel is in flight, concurrent ProbeBridge observes ModelTinyText05B as loaded.
		reportLoaded.Store(true)
		_ = em.ProbeBridge(context.Background())

		// Rollback lease still protects the 1000 MB cap during UnloadModel.
		if got := em.ReservedMemoryBytes(); got != 600*mb {
			t.Fatalf("expected 600 MB reserved during rollback UnloadModel, got %d", got)
		}
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected 1.5B blocked during rollback UnloadModel, got %v", err)
		}

		// 3. Rollback UnloadModel succeeds: ResidentMemoryBytes and ReservedMemoryBytes MUST both be 0.
		close(releaseUnload)
		if err := <-loadErrCh; !errors.Is(err, context.Canceled) {
			t.Fatalf("expected cancelled LoadModelContext to return context.Canceled, got %v", err)
		}
		if got := em.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("stale bridgeResident remained after rollback UnloadModel succeeded: ResidentMemoryBytes() = %d, want 0", got)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected ReservedMemoryBytes() == 0 after rollback, got %d", got)
		}
		if p := findProfile(t, em.Status().Models, edgemodel.ModelTinyText05B); p.State != edgemodel.ModelStateReady {
			t.Fatalf("expected rolled-back model state ready, got %+v", p)
		}

		// 4. Subsequent 600 MB model load under 1000 MB cap must now succeed!
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
			t.Fatalf("expected LoadModel(1.5B) to succeed after rollback cleared residency, got %v", err)
		}
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("expected ResidentMemoryBytes() == 600 MB for 1.5B, got %d", got)
		}
	})

	t.Run("StaleProbeStartedBeforeRollbackCompletesDoesNotResurrectResidency", func(t *testing.T) {
		t.Parallel()
		loadEntered := make(chan struct{})
		releaseLoad := make(chan struct{})
		unloadEntered := make(chan struct{})
		releaseUnload := make(chan struct{})
		probeEntered := make(chan struct{})
		releaseProbe := make(chan struct{})

		var (
			probeSeq   atomic.Int64
			bridgeLive atomic.Bool
		)

		bridge := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridge.kind = edgemodel.BackendAppleFM
		bridge.probeFn = func(_ context.Context) (edgemodel.ProbeResult, error) {
			n := probeSeq.Add(1)
			st := edgemodel.ModelStateReady
			var loaded []string
			if n == 2 {
				// Stale probe starts while rollback UnloadModel is still running, reads "loaded",
				// and returns AFTER rollback UnloadModel succeeds.
				st = edgemodel.ModelStateLoaded
				loaded = []string{string(edgemodel.ModelTinyText05B)}
				close(probeEntered)
				<-releaseProbe
			} else if n >= 3 && bridgeLive.Load() {
				st = edgemodel.ModelStateLoaded
				loaded = []string{string(edgemodel.ModelTinyText05B)}
			}
			return edgemodel.ProbeResult{
				Reachable: true,
				Backend:   edgemodel.BackendAppleFM,
				Models:    []string{string(edgemodel.ModelTinyText05B), string(edgemodel.ModelEdgeChat15B)},
				ModelDetails: []edgemodel.BridgeModelInfo{
					{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: st},
					{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
				},
				Health: &edgemodel.BridgeHealth{
					Status:       "ok",
					Backend:      edgemodel.BackendAppleFM,
					ThermalState: edgemodel.ThermalNominal,
					LoadedModels: loaded,
				},
			}, nil
		}
		bridge.loadFn = func(_ context.Context, id edgemodel.ModelID) error {
			if id == edgemodel.ModelTinyText05B {
				close(loadEntered)
				<-releaseLoad
			}
			return nil
		}
		bridge.unloadFn = func(ctx context.Context, id edgemodel.ModelID) error {
			if id == edgemodel.ModelTinyText05B {
				close(unloadEntered)
				select {
				case <-releaseUnload:
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			return nil
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       int(capMB),
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(bridge)
		_ = em.ProbeBridge(context.Background())

		// 1. Cancel LoadModelContext and enter rollback UnloadModel.
		loadCtx, cancelLoad := context.WithCancel(context.Background())
		loadErrCh := make(chan error, 1)
		go func() {
			loadErrCh <- em.LoadModelContext(loadCtx, edgemodel.ModelTinyText05B)
		}()
		<-loadEntered
		cancelLoad()
		close(releaseLoad)
		<-unloadEntered

		// 2. Start concurrent ProbeBridge BEFORE rollback UnloadModel completes; pause it inside Probe.
		probeDoneCh := make(chan edgemodel.EngineStatus, 1)
		go func() {
			probeDoneCh <- em.ProbeBridge(context.Background())
		}()
		<-probeEntered

		// 3. Complete rollback UnloadModel BEFORE the stale ProbeBridge returns.
		close(releaseUnload)
		if err := <-loadErrCh; !errors.Is(err, context.Canceled) {
			t.Fatalf("expected cancelled LoadModelContext to return context.Canceled, got %v", err)
		}
		if got := em.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("expected ResidentMemoryBytes() == 0 immediately after rollback, got %d", got)
		}

		// 4. Release the stale ProbeBridge: it MUST NOT resurrect bridgeResident[ModelTinyText05B]!
		close(releaseProbe)
		<-probeDoneCh

		if got := em.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("stale ProbeBridge resurrected bridgeResident: ResidentMemoryBytes() = %d, want 0", got)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected ReservedMemoryBytes() == 0, got %d", got)
		}
		if p := findProfile(t, em.Status().Models, edgemodel.ModelTinyText05B); p.State != edgemodel.ModelStateReady {
			t.Fatalf("stale ProbeBridge flipped model state back to %s", p.State)
		}

		// 5. Subsequent 600 MB model load succeeds cleanly.
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
			t.Fatalf("expected LoadModel(1.5B) to succeed after stale probe ignored, got %v", err)
		}

		// 6. A fresh ProbeBridge started AFTER eviction still syncs genuinely loaded bridge models.
		if err := em.UnloadModel(edgemodel.ModelEdgeChat15B); err != nil {
			t.Fatalf("UnloadModel(1.5B): %v", err)
		}
		bridgeLive.Store(true)
		_ = em.ProbeBridge(context.Background())
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("fresh post-eviction ProbeBridge failed to sync live loaded model: got %d, want %d", got, 600*mb)
		}
	})

	t.Run("ProbeCompletesDuringCancelledLoadBeforeRollbackStillUnloadsCleanly", func(t *testing.T) {
		t.Parallel()
		loadEntered := make(chan struct{})
		releaseLoad := make(chan struct{})
		var (
			reportLoaded atomic.Bool
			unloadCalls  atomic.Int64
		)

		bridge := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridge.kind = edgemodel.BackendAppleFM
		bridge.probeFn = func(_ context.Context) (edgemodel.ProbeResult, error) {
			st := edgemodel.ModelStateReady
			var loaded []string
			if reportLoaded.Load() {
				st = edgemodel.ModelStateLoaded
				loaded = []string{string(edgemodel.ModelTinyText05B)}
			}
			return edgemodel.ProbeResult{
				Reachable: true,
				Backend:   edgemodel.BackendAppleFM,
				Models:    []string{string(edgemodel.ModelTinyText05B), string(edgemodel.ModelEdgeChat15B)},
				ModelDetails: []edgemodel.BridgeModelInfo{
					{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: st},
					{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
				},
				Health: &edgemodel.BridgeHealth{
					Status:       "ok",
					Backend:      edgemodel.BackendAppleFM,
					ThermalState: edgemodel.ThermalNominal,
					LoadedModels: loaded,
				},
			}, nil
		}
		bridge.loadFn = func(_ context.Context, id edgemodel.ModelID) error {
			if id == edgemodel.ModelTinyText05B {
				close(loadEntered)
				<-releaseLoad
			}
			return nil
		}
		bridge.unloadFn = func(_ context.Context, _ edgemodel.ModelID) error {
			unloadCalls.Add(1)
			return nil
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       int(capMB),
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(bridge)
		_ = em.ProbeBridge(context.Background())

		// Start LoadModelContext, then run ProbeBridge returning "loaded" WHILE LoadModel is still running.
		loadCtx, cancelLoad := context.WithCancel(context.Background())
		loadErrCh := make(chan error, 1)
		go func() {
			loadErrCh <- em.LoadModelContext(loadCtx, edgemodel.ModelTinyText05B)
		}()
		<-loadEntered

		reportLoaded.Store(true)
		_ = em.ProbeBridge(context.Background())

		// Cancel loadCtx and unblock LoadModel: rollback MUST still run UnloadModel and leave 0 resident bytes.
		cancelLoad()
		close(releaseLoad)
		if err := <-loadErrCh; !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
		if got := unloadCalls.Load(); got != 1 {
			t.Fatalf("expected rollback UnloadModel to run once despite mid-load ProbeBridge, got %d", got)
		}
		if got := em.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("expected ResidentMemoryBytes() == 0, got %d", got)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected ReservedMemoryBytes() == 0, got %d", got)
		}
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
			t.Fatalf("expected LoadModel(1.5B) to succeed after rollback, got %v", err)
		}
	})

	t.Run("ProbeDuringExplicitUnloadPreservesResidentBudgetUntilUnloadSucceeds", func(t *testing.T) {
		t.Parallel()
		unloadEntered := make(chan struct{})
		releaseUnload := make(chan struct{})
		var (
			failFirstUnload atomic.Bool
			unloadCalls     atomic.Int64
			bridgeLoaded    atomic.Bool
		)
		failFirstUnload.Store(true)
		bridgeLoaded.Store(true)

		bridge := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateLoaded},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridge.kind = edgemodel.BackendAppleFM
		bridge.probeFn = func(_ context.Context) (edgemodel.ProbeResult, error) {
			st := edgemodel.ModelStateReady
			var loaded []string
			if bridgeLoaded.Load() {
				st = edgemodel.ModelStateLoaded
				loaded = []string{string(edgemodel.ModelTinyText05B)}
			}
			return edgemodel.ProbeResult{
				Reachable: true,
				Backend:   edgemodel.BackendAppleFM,
				Models:    []string{string(edgemodel.ModelTinyText05B), string(edgemodel.ModelEdgeChat15B)},
				ModelDetails: []edgemodel.BridgeModelInfo{
					{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: st},
					{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
				},
				Health: &edgemodel.BridgeHealth{
					Status:       "ok",
					Backend:      edgemodel.BackendAppleFM,
					ThermalState: edgemodel.ThermalNominal,
					LoadedModels: loaded,
				},
			}, nil
		}
		bridge.unloadFn = func(_ context.Context, _ edgemodel.ModelID) error {
			n := unloadCalls.Add(1)
			if n == 1 {
				close(unloadEntered)
				<-releaseUnload
				if failFirstUnload.Load() {
					return errors.New("unload failed on bridge")
				}
			}
			bridgeLoaded.Store(false)
			return nil
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       int(capMB),
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(bridge)
		_ = em.ProbeBridge(context.Background())

		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("expected 600 MB resident after initial probe, got %d", got)
		}

		// Start explicit UnloadModelContext and block inside bridge.UnloadModel.
		u1ErrCh := make(chan error, 1)
		go func() {
			u1ErrCh <- em.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-unloadEntered

		// Mid-unload ProbeBridge MUST NOT wipe existing bridgeResident[0.5B] before UnloadModel succeeds!
		_ = em.ProbeBridge(context.Background())
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("mid-unload ProbeBridge wiped resident budget while UnloadModel was in flight: got %d, want %d", got, 600*mb)
		}
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected 1.5B blocked while 0.5B unload is still in flight, got %v", err)
		}

		// First unload fails: 0.5B is still resident in native memory so budget MUST stay charged.
		close(releaseUnload)
		if err := <-u1ErrCh; err == nil {
			t.Fatal("expected first UnloadModelContext to fail")
		}
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("failed UnloadModel must keep ResidentMemoryBytes() == 600 MB, got %d", got)
		}
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected 1.5B still blocked after failed 0.5B unload, got %v", err)
		}

		// Second unload succeeds: clears bridgeResident cleanly and unblocks 1.5B.
		if err := em.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("second UnloadModelContext: %v", err)
		}
		if got := em.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("expected ResidentMemoryBytes() == 0 after second unload succeeded, got %d", got)
		}
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
			t.Fatalf("expected LoadModel(1.5B) to succeed after 0.5B eviction, got %v", err)
		}
	})

	t.Run("StaleProbeStartedBeforeLoadCommitDoesNotClobberLoadedState", func(t *testing.T) {
		t.Parallel()
		probeEntered := make(chan struct{})
		releaseProbe := make(chan struct{})
		var probeSeq atomic.Int64

		bridge := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridge.kind = edgemodel.BackendAppleFM
		bridge.probeFn = func(_ context.Context) (edgemodel.ProbeResult, error) {
			n := probeSeq.Add(1)
			if n == 2 {
				close(probeEntered)
				<-releaseProbe
			}
			return edgemodel.ProbeResult{
				Reachable: true,
				Backend:   edgemodel.BackendAppleFM,
				Models:    []string{string(edgemodel.ModelTinyText05B), string(edgemodel.ModelEdgeChat15B)},
				ModelDetails: []edgemodel.BridgeModelInfo{
					{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
					{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
				},
				Health: &edgemodel.BridgeHealth{
					Status:       "ok",
					Backend:      edgemodel.BackendAppleFM,
					ThermalState: edgemodel.ThermalNominal,
				},
			}, nil
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       int(capMB),
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(bridge)
		_ = em.ProbeBridge(context.Background())

		// Start stale ProbeBridge (returns ModelTinyText05B = Ready) BEFORE LoadModelContext runs.
		probeDoneCh := make(chan edgemodel.EngineStatus, 1)
		go func() {
			probeDoneCh <- em.ProbeBridge(context.Background())
		}()
		<-probeEntered

		// Commit LoadModelContext(ModelTinyText05B) while stale probe is in flight.
		if err := em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("LoadModelContext(0.5B): %v", err)
		}
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("expected 600 MB resident after commit, got %d", got)
		}

		// Release stale probe: it MUST NOT downgrade ModelTinyText05B back to Ready or drop ResidentMemoryBytes!
		close(releaseProbe)
		<-probeDoneCh

		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("stale probe dropped ResidentMemoryBytes() after load commit: got %d, want %d", got, 600*mb)
		}
		if p := findProfile(t, em.Status().Models, edgemodel.ModelTinyText05B); p.State != edgemodel.ModelStateLoaded {
			t.Fatalf("stale probe overwrote loaded state to %s", p.State)
		}
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected 1.5B blocked because 0.5B remains loaded, got %v", err)
		}
	})
}

func TestBlockedUnloadRetainsResidentBudgetAcrossUnreachableProbeAndReplacement(t *testing.T) {
	t.Parallel()

	t.Run("UnreachableAndRecoveryProbeDuringBlockedUnloadEnforcesCap", func(t *testing.T) {
		t.Parallel()
		const capMB = int64(1000)

		unloadEntered := make(chan struct{})
		releaseUnload := make(chan struct{})
		var (
			probeFail    atomic.Bool
			bridgeLoaded atomic.Bool
		)
		bridgeLoaded.Store(true)

		bridge := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateLoaded},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridge.kind = edgemodel.BackendAppleFM
		bridge.probeFn = func(_ context.Context) (edgemodel.ProbeResult, error) {
			if probeFail.Load() {
				return edgemodel.ProbeResult{Reachable: false}, errors.New("bridge temporarily unreachable")
			}
			st := edgemodel.ModelStateReady
			var loaded []string
			if bridgeLoaded.Load() {
				st = edgemodel.ModelStateLoaded
				loaded = []string{string(edgemodel.ModelTinyText05B)}
			}
			return edgemodel.ProbeResult{
				Reachable: true,
				Backend:   edgemodel.BackendAppleFM,
				Models:    []string{string(edgemodel.ModelTinyText05B), string(edgemodel.ModelEdgeChat15B)},
				ModelDetails: []edgemodel.BridgeModelInfo{
					{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: st},
					{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
				},
				Health: &edgemodel.BridgeHealth{
					Status:       "ok",
					Backend:      edgemodel.BackendAppleFM,
					ThermalState: edgemodel.ThermalNominal,
					LoadedModels: loaded,
				},
			}, nil
		}
		bridge.unloadFn = func(ctx context.Context, id edgemodel.ModelID) error {
			if id == edgemodel.ModelTinyText05B {
				close(unloadEntered)
				select {
				case <-releaseUnload:
					bridgeLoaded.Store(false)
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			}
			return nil
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       int(capMB),
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(bridge)
		_ = em.ProbeBridge(context.Background())
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("expected 600 MB resident initially, got %d", got)
		}

		// 1. Start UnloadModelContext(0.5B) and block inside bridge.UnloadModel.
		unloadErrCh := make(chan error, 1)
		go func() {
			unloadErrCh <- em.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-unloadEntered

		// 2. Failing/unreachable ProbeBridge while UnloadModel is blocked MUST keep 600 MB charged.
		probeFail.Store(true)
		stUnreachable := em.ProbeBridge(context.Background())
		if stUnreachable.BridgeReachable {
			t.Fatal("expected bridge unreachable after failing ProbeBridge")
		}
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("expected ResidentMemoryBytes() == 600 MB while unreachable with blocked unload, got %d", got)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected ReservedMemoryBytes() == 0 for explicit unload, got %d", got)
		}

		// Also exercise failing DiscoverBridge while UnloadModel is blocked.
		if _, err := em.DiscoverBridge(context.Background(), edgemodel.BridgeCandidate{
			Backend: edgemodel.BackendLlamaCpp,
			URL:     "http://127.0.0.1:1",
		}); err == nil {
			t.Fatal("expected failing DiscoverBridge against unreachable port")
		}
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("expected ResidentMemoryBytes() == 600 MB after failing DiscoverBridge, got %d", got)
		}

		// 3. Recovery ProbeBridge BEFORE blocked UnloadModel returns MUST retain 600 MB residency
		// and reject a second 600 MB native LoadModel under the 1000 MB cap.
		probeFail.Store(false)
		stRecovered := em.ProbeBridge(context.Background())
		if !stRecovered.BridgeReachable {
			t.Fatal("expected bridge reachable after recovery ProbeBridge")
		}
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("recovery ProbeBridge lost active-unload residency: ResidentMemoryBytes() = %d, want %d", got, 600*mb)
		}
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected 600 MB native LoadModel(1.5B) rejected under 1000 MB cap while 0.5B unload is blocked, got %v", err)
		}

		// 4. Unblock UnloadModel (succeeds): residency drops to 0 and 1.5B load succeeds!
		close(releaseUnload)
		if err := <-unloadErrCh; err != nil {
			t.Fatalf("UnloadModelContext(0.5B): %v", err)
		}
		if got := em.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("expected ResidentMemoryBytes() == 0 after unload succeeded, got %d", got)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected ReservedMemoryBytes() == 0, got %d", got)
		}
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
			t.Fatalf("expected LoadModel(1.5B) to succeed after 0.5B unload completed, got %v", err)
		}
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("expected ResidentMemoryBytes() == 600 MB for 1.5B, got %d", got)
		}
	})

	t.Run("UnreachableBuiltinFallbackRejectedUnderTightCapWhileUnloadBlocked", func(t *testing.T) {
		t.Parallel()
		const capMB = int64(600)

		unloadEntered := make(chan struct{})
		releaseUnload := make(chan struct{})
		var probeFail atomic.Bool

		bridge := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateLoaded},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridge.kind = edgemodel.BackendAppleFM
		bridge.probeFn = func(_ context.Context) (edgemodel.ProbeResult, error) {
			if probeFail.Load() {
				return edgemodel.ProbeResult{Reachable: false}, errors.New("bridge unreachable")
			}
			return edgemodel.ProbeResult{
				Reachable: true,
				Backend:   edgemodel.BackendAppleFM,
				Models:    []string{string(edgemodel.ModelTinyText05B), string(edgemodel.ModelEdgeChat15B)},
				ModelDetails: []edgemodel.BridgeModelInfo{
					{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateLoaded},
					{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
				},
				Health: &edgemodel.BridgeHealth{
					Status:       "ok",
					Backend:      edgemodel.BackendAppleFM,
					ThermalState: edgemodel.ThermalNominal,
					LoadedModels: []string{string(edgemodel.ModelTinyText05B)},
				},
			}, nil
		}
		bridge.unloadFn = func(ctx context.Context, _ edgemodel.ModelID) error {
			close(unloadEntered)
			select {
			case <-releaseUnload:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       int(capMB),
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(bridge)
		_ = em.ProbeBridge(context.Background())

		unloadErrCh := make(chan error, 1)
		go func() {
			unloadErrCh <- em.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-unloadEntered

		// Bridge becomes unreachable while UnloadModel is blocked: builtin fallback load (600 + 16 > 600) MUST fail!
		probeFail.Store(true)
		_ = em.ProbeBridge(context.Background())
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("expected ResidentMemoryBytes() == 600 MB while unreachable, got %d", got)
		}
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected builtin fallback LoadModel rejected while blocked unload holds 600 MB, got %v", err)
		}

		// Once blocked UnloadModel exits, builtin fallback load succeeds!
		close(releaseUnload)
		if err := <-unloadErrCh; err != nil {
			t.Fatalf("UnloadModelContext(0.5B): %v", err)
		}
		if got := em.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("expected ResidentMemoryBytes() == 0 after unload exited, got %d", got)
		}
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
			t.Fatalf("expected builtin fallback LoadModel to succeed once unload completed, got %v", err)
		}
	})

	t.Run("FailedUnloadAcrossUnreachableAndRecoveryProbeRetainsResidency", func(t *testing.T) {
		t.Parallel()
		const capMB = int64(1000)

		unloadEntered := make(chan struct{})
		releaseUnload := make(chan struct{})
		var (
			probeFail    atomic.Bool
			unloadCalls  atomic.Int64
			bridgeLoaded atomic.Bool
		)
		bridgeLoaded.Store(true)

		bridge := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateLoaded},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridge.kind = edgemodel.BackendAppleFM
		bridge.probeFn = func(_ context.Context) (edgemodel.ProbeResult, error) {
			if probeFail.Load() {
				return edgemodel.ProbeResult{Reachable: false}, errors.New("bridge unreachable")
			}
			st := edgemodel.ModelStateReady
			var loaded []string
			if bridgeLoaded.Load() {
				st = edgemodel.ModelStateLoaded
				loaded = []string{string(edgemodel.ModelTinyText05B)}
			}
			return edgemodel.ProbeResult{
				Reachable: true,
				Backend:   edgemodel.BackendAppleFM,
				Models:    []string{string(edgemodel.ModelTinyText05B), string(edgemodel.ModelEdgeChat15B)},
				ModelDetails: []edgemodel.BridgeModelInfo{
					{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: st},
					{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
				},
				Health: &edgemodel.BridgeHealth{
					Status:       "ok",
					Backend:      edgemodel.BackendAppleFM,
					ThermalState: edgemodel.ThermalNominal,
					LoadedModels: loaded,
				},
			}, nil
		}
		bridge.unloadFn = func(_ context.Context, _ edgemodel.ModelID) error {
			if unloadCalls.Add(1) == 1 {
				close(unloadEntered)
				<-releaseUnload
				return errors.New("native eviction failed")
			}
			bridgeLoaded.Store(false)
			return nil
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       int(capMB),
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(bridge)
		_ = em.ProbeBridge(context.Background())

		unloadErrCh := make(chan error, 1)
		go func() {
			unloadErrCh <- em.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-unloadEntered

		// Unreachable probe -> recovery probe while UnloadModel is still blocked.
		probeFail.Store(true)
		_ = em.ProbeBridge(context.Background())
		probeFail.Store(false)
		_ = em.ProbeBridge(context.Background())

		// UnloadModel fails: 0.5B is STILL resident in native memory so ResidentMemoryBytes MUST stay 600 MB!
		close(releaseUnload)
		if err := <-unloadErrCh; err == nil {
			t.Fatal("expected first UnloadModelContext to return error")
		}
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("failed UnloadModel across unreachable->recovery probe lost residency: got %d, want %d", got, 600*mb)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected ReservedMemoryBytes() == 0, got %d", got)
		}
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected 1.5B still blocked after failed 0.5B unload, got %v", err)
		}

		// Subsequent retry succeeds: clears residency and allows 1.5B load.
		if err := em.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("retry UnloadModelContext(0.5B): %v", err)
		}
		if got := em.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("expected ResidentMemoryBytes() == 0 after retry unload succeeded, got %d", got)
		}
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
			t.Fatalf("expected LoadModel(1.5B) to succeed after retry unload, got %v", err)
		}
	})

	t.Run("BlockedUnloadAcrossCloseAndBridgeReplacementRetainsDetachedBudget", func(t *testing.T) {
		t.Parallel()

		// Subcase A: Close() while UnloadModel is blocked (600 MB cap).
		closeUnloadEntered := make(chan struct{})
		releaseCloseUnload := make(chan struct{})
		bridgeClose := newLifecycleTestBridge(600, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateLoaded},
		})
		bridgeClose.unloadFn = func(_ context.Context, _ edgemodel.ModelID) error {
			close(closeUnloadEntered)
			<-releaseCloseUnload
			return nil
		}

		emClose := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       600,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		emClose.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		emClose.SetBridgeEngine(bridgeClose)
		_ = emClose.ProbeBridge(context.Background())

		closeUnloadErrCh := make(chan error, 1)
		go func() {
			closeUnloadErrCh <- emClose.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-closeUnloadEntered

		if err := emClose.Close(); err != nil {
			t.Fatalf("Close(): %v", err)
		}
		if got := emClose.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("Close() dropped detached active-unload footprint: ResidentMemoryBytes() = %d, want %d", got, 600*mb)
		}
		if got := emClose.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected ReservedMemoryBytes() == 0, got %d", got)
		}
		if err := emClose.LoadModel(edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected builtin LoadModel rejected after Close() while detached unload is blocked, got %v", err)
		}

		close(releaseCloseUnload)
		if err := <-closeUnloadErrCh; err != nil {
			t.Fatalf("detached UnloadModelContext: %v", err)
		}
		if got := emClose.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("expected ResidentMemoryBytes() == 0 after detached unload finished, got %d", got)
		}
		if err := emClose.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
			t.Fatalf("expected builtin LoadModel to succeed after detached unload exited, got %v", err)
		}

		// Subcase B: SetBridgeEngine(bridgeB) while bridgeA UnloadModel is blocked (1000 MB cap),
		// verifying BOTH a different model AND the same ModelID on bridgeB are rejected (no cross-gen dedup).
		swapUnloadEntered := make(chan struct{})
		releaseSwapUnload := make(chan struct{})
		bridgeA := newLifecycleTestBridge(1000, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateLoaded},
		})
		bridgeA.unloadFn = func(_ context.Context, _ edgemodel.ModelID) error {
			close(swapUnloadEntered)
			<-releaseSwapUnload
			return nil
		}
		bridgeB := newLifecycleTestBridge(1000, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})

		emSwap := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       1000,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		emSwap.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		emSwap.SetBridgeEngine(bridgeA)
		_ = emSwap.ProbeBridge(context.Background())

		swapUnloadErrCh := make(chan error, 1)
		go func() {
			swapUnloadErrCh <- emSwap.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-swapUnloadEntered

		emSwap.SetBridgeEngine(bridgeB)
		_ = emSwap.ProbeBridge(context.Background())

		if got := emSwap.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("SetBridgeEngine(bridgeB) dropped detached active-unload footprint: got %d, want %d", got, 600*mb)
		}
		if got := emSwap.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected ReservedMemoryBytes() == 0, got %d", got)
		}
		if err := emSwap.LoadModel(edgemodel.ModelTinyText05B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected same ModelID load on bridgeB rejected while bridgeA unload holds 600 MB (no cross-gen dedup), got %v", err)
		}
		if err := emSwap.LoadModel(edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected 1.5B load on bridgeB rejected while bridgeA unload holds 600 MB, got %v", err)
		}

		close(releaseSwapUnload)
		if err := <-swapUnloadErrCh; err != nil {
			t.Fatalf("bridgeA UnloadModelContext: %v", err)
		}
		if got := emSwap.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("expected ResidentMemoryBytes() == 0 after bridgeA unload finished, got %d", got)
		}
		if err := emSwap.LoadModel(edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("expected bridgeB LoadModel(0.5B) to succeed once bridgeA unload finished, got %v", err)
		}
		if got := emSwap.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("expected ResidentMemoryBytes() == 600 MB on bridgeB, got %d", got)
		}
	})
}

func TestFailedUnloadAfterUnreachableOrReplacementRetainsResidentBudgetUntilRecovered(t *testing.T) {
	t.Parallel()

	t.Run("UnreachableProbeAndFailedUnloadRetainsBudgetUntilRetryOrAuthoritativeProbe", func(t *testing.T) {
		t.Parallel()

		// Subcase A: 600 MB cap, unreachable probe + failed UnloadModel -> builtin fallback REJECTED ->
		// recover via retry UnloadModel while still unreachable (and UnloadAllContext).
		unloadEntered := make(chan struct{})
		releaseUnload := make(chan struct{})
		var (
			probeFail   atomic.Bool
			unloadCalls atomic.Int64
		)

		bridge := newLifecycleTestBridge(600, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateLoaded},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridge.kind = edgemodel.BackendAppleFM
		bridge.probeFn = func(_ context.Context) (edgemodel.ProbeResult, error) {
			if probeFail.Load() {
				return edgemodel.ProbeResult{Reachable: false}, errors.New("bridge unreachable")
			}
			return edgemodel.ProbeResult{
				Reachable: true,
				Backend:   edgemodel.BackendAppleFM,
				Models:    []string{string(edgemodel.ModelTinyText05B), string(edgemodel.ModelEdgeChat15B)},
				ModelDetails: []edgemodel.BridgeModelInfo{
					{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateLoaded},
					{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
				},
				Health: &edgemodel.BridgeHealth{
					Status:       "ok",
					Backend:      edgemodel.BackendAppleFM,
					ThermalState: edgemodel.ThermalNominal,
					LoadedModels: []string{string(edgemodel.ModelTinyText05B)},
				},
			}, nil
		}
		bridge.unloadFn = func(_ context.Context, _ edgemodel.ModelID) error {
			if unloadCalls.Add(1) == 1 {
				close(unloadEntered)
				<-releaseUnload
				return errors.New("eviction failed while unreachable")
			}
			return nil
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       600,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(bridge)
		_ = em.ProbeBridge(context.Background())

		unloadErrCh := make(chan error, 1)
		go func() {
			unloadErrCh <- em.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-unloadEntered

		// Bridge becomes unreachable while UnloadModel is blocked, then UnloadModel returns error.
		probeFail.Store(true)
		_ = em.ProbeBridge(context.Background())
		close(releaseUnload)
		if err := <-unloadErrCh; err == nil {
			t.Fatal("expected UnloadModelContext to fail")
		}

		// Retained failed-eviction footprint MUST stay 600 MB and block subsequent builtin load!
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("failed UnloadModel after unreachable probe lost residency: ResidentMemoryBytes() = %d, want %d", got, 600*mb)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected ReservedMemoryBytes() == 0, got %d", got)
		}
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected builtin LoadModel rejected while failed eviction retains 600 MB, got %v", err)
		}

		// Recovery path (a): retry UnloadModel while still unreachable succeeds and clears retained residency!
		if err := em.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("unreachable retry UnloadModelContext failed: %v", err)
		}
		if got := unloadCalls.Load(); got != 2 {
			t.Fatalf("expected unreachable retry to invoke loader.UnloadModel (calls=%d)", got)
		}
		if got := em.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("expected ResidentMemoryBytes() == 0 after retry unload succeeded, got %d", got)
		}
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
			t.Fatalf("expected LoadModel to succeed once retained eviction cleared, got %v", err)
		}

		// Subcase B: 1000 MB cap, unreachable probe + failed UnloadModel -> recovery path (b) via
		// authoritative ProbeBridge reporting model absent clears retained bytes cleanly!
		unloadEntered2 := make(chan struct{})
		releaseUnload2 := make(chan struct{})
		var (
			probeFail2    atomic.Bool
			bridgeLoaded2 atomic.Bool
		)
		bridgeLoaded2.Store(true)
		bridge2 := newLifecycleTestBridge(1000, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateLoaded},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridge2.kind = edgemodel.BackendAppleFM
		bridge2.probeFn = func(_ context.Context) (edgemodel.ProbeResult, error) {
			if probeFail2.Load() {
				return edgemodel.ProbeResult{Reachable: false}, errors.New("bridge unreachable")
			}
			st := edgemodel.ModelStateReady
			var loaded []string
			if bridgeLoaded2.Load() {
				st = edgemodel.ModelStateLoaded
				loaded = []string{string(edgemodel.ModelTinyText05B)}
			}
			return edgemodel.ProbeResult{
				Reachable: true,
				Backend:   edgemodel.BackendAppleFM,
				Models:    []string{string(edgemodel.ModelTinyText05B), string(edgemodel.ModelEdgeChat15B)},
				ModelDetails: []edgemodel.BridgeModelInfo{
					{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: st},
					{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
				},
				Health: &edgemodel.BridgeHealth{
					Status:       "ok",
					Backend:      edgemodel.BackendAppleFM,
					ThermalState: edgemodel.ThermalNominal,
					LoadedModels: loaded,
				},
			}, nil
		}
		bridge2.unloadFn = func(_ context.Context, _ edgemodel.ModelID) error {
			close(unloadEntered2)
			<-releaseUnload2
			return errors.New("eviction RPC timed out")
		}

		em2 := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       1000,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em2.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em2.SetBridgeEngine(bridge2)
		_ = em2.ProbeBridge(context.Background())

		u2ErrCh := make(chan error, 1)
		go func() {
			u2ErrCh <- em2.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-unloadEntered2

		probeFail2.Store(true)
		_ = em2.ProbeBridge(context.Background())
		close(releaseUnload2)
		if err := <-u2ErrCh; err == nil {
			t.Fatal("expected em2 UnloadModelContext to fail")
		}
		if got := em2.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("expected em2 ResidentMemoryBytes() == 600 MB after failed unload while unreachable, got %d", got)
		}

		// Authoritative ProbeBridge reporting model absent clears retained bytes to 0 and allows 1.5B!
		bridgeLoaded2.Store(false)
		probeFail2.Store(false)
		_ = em2.ProbeBridge(context.Background())
		if got := em2.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("authoritative absent ProbeBridge failed to clear retained eviction: got %d, want 0", got)
		}
		if err := em2.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
			t.Fatalf("expected LoadModel(1.5B) to succeed after authoritative probe cleared retained bytes, got %v", err)
		}
	})

	t.Run("CloseAndBridgeReplacementWithFailedUnloadRetainsBudgetAndReconcilesOnABA", func(t *testing.T) {
		t.Parallel()

		// Subcase A: Close() + failed unload under 600 MB cap -> builtin load REJECTED ->
		// ABA reattach A + UnloadAllContext while unreachable clears retained bytes cleanly.
		closeEntered := make(chan struct{})
		releaseClose := make(chan struct{})
		var closeUnloadCalls atomic.Int64
		bridgeClose := newLifecycleTestBridge(600, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateLoaded},
		})
		bridgeClose.unloadFn = func(_ context.Context, _ edgemodel.ModelID) error {
			if closeUnloadCalls.Add(1) == 1 {
				close(closeEntered)
				<-releaseClose
				return errors.New("unload failed after Close")
			}
			return nil
		}

		emClose := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       600,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		emClose.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		emClose.SetBridgeEngine(bridgeClose)
		_ = emClose.ProbeBridge(context.Background())

		uCloseErrCh := make(chan error, 1)
		go func() {
			uCloseErrCh <- emClose.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-closeEntered

		if err := emClose.Close(); err != nil {
			t.Fatalf("Close(): %v", err)
		}
		close(releaseClose)
		if err := <-uCloseErrCh; err == nil {
			t.Fatal("expected detached UnloadModelContext to return error")
		}

		if got := emClose.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("failed unload after Close() lost residency: ResidentMemoryBytes() = %d, want %d", got, 600*mb)
		}
		if got := emClose.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected ReservedMemoryBytes() == 0, got %d", got)
		}
		if err := emClose.LoadModel(edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected builtin LoadModel rejected while failed detached unload retains 600 MB, got %v", err)
		}

		// Reattach bridgeClose (still unreachable) and recover via UnloadAllContext.
		emClose.SetBridgeEngine(bridgeClose)
		if err := emClose.UnloadAllContext(context.Background()); err != nil {
			t.Fatalf("UnloadAllContext retry after ABA reattach: %v", err)
		}
		if got := emClose.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("expected ResidentMemoryBytes() == 0 after UnloadAllContext retry succeeded, got %d", got)
		}
		if err := emClose.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
			t.Fatalf("expected builtin LoadModel to succeed once retained eviction cleared, got %v", err)
		}

		// Subcase B: SetBridgeEngine(bridgeB) + failed unload on bridgeA under 1000 MB cap ->
		// bridgeB loads rejected -> ABA reattach bridgeA + authoritative ProbeBridge (loaded: no
		// double-count; absent: cleared to 0).
		swapEntered := make(chan struct{})
		releaseSwap := make(chan struct{})
		var (
			aLoaded atomic.Bool
			aFails  atomic.Int64
		)
		aLoaded.Store(true)
		bridgeA := newLifecycleTestBridge(1000, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateLoaded},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridgeA.kind = edgemodel.BackendAppleFM
		bridgeA.probeFn = func(_ context.Context) (edgemodel.ProbeResult, error) {
			st := edgemodel.ModelStateReady
			var loaded []string
			if aLoaded.Load() {
				st = edgemodel.ModelStateLoaded
				loaded = []string{string(edgemodel.ModelTinyText05B)}
			}
			return edgemodel.ProbeResult{
				Reachable: true,
				Backend:   edgemodel.BackendAppleFM,
				Models:    []string{string(edgemodel.ModelTinyText05B), string(edgemodel.ModelEdgeChat15B)},
				ModelDetails: []edgemodel.BridgeModelInfo{
					{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: st},
					{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
				},
				Health: &edgemodel.BridgeHealth{
					Status:       "ok",
					Backend:      edgemodel.BackendAppleFM,
					ThermalState: edgemodel.ThermalNominal,
					LoadedModels: loaded,
				},
			}, nil
		}
		bridgeA.unloadFn = func(_ context.Context, _ edgemodel.ModelID) error {
			n := aFails.Add(1)
			if n == 1 {
				close(swapEntered)
				<-releaseSwap
				return errors.New("bridgeA unload failed after swap")
			}
			return errors.New("bridgeA unload failed again")
		}

		bridgeB := newLifecycleTestBridge(1000, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridgeB.kind = edgemodel.BackendLiteRT

		emSwap := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       1000,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		emSwap.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		emSwap.SetBridgeEngine(bridgeA)
		_ = emSwap.ProbeBridge(context.Background())

		uSwapErrCh := make(chan error, 1)
		go func() {
			uSwapErrCh <- emSwap.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-swapEntered

		emSwap.SetBridgeEngine(bridgeB)
		_ = emSwap.ProbeBridge(context.Background())
		close(releaseSwap)
		if err := <-uSwapErrCh; err == nil {
			t.Fatal("expected bridgeA UnloadModelContext to fail")
		}

		// bridgeA retained 600 MB MUST stay charged across bridgeB probes and reject 600 MB bridgeB loads!
		_ = emSwap.ProbeBridge(context.Background())
		if got := emSwap.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("bridgeB probe cleared bridgeA retained eviction: got %d, want %d", got, 600*mb)
		}
		if err := emSwap.LoadModel(edgemodel.ModelTinyText05B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected bridgeB LoadModel(0.5B) rejected while bridgeA retains 600 MB, got %v", err)
		}
		if err := emSwap.LoadModel(edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected bridgeB LoadModel(1.5B) rejected while bridgeA retains 600 MB, got %v", err)
		}

		// ABA reattach bridgeA + authoritative ProbeBridge reporting 0.5B STILL loaded:
		// MUST adopt without double-counting (600 MB, NOT 1200 MB).
		emSwap.SetBridgeEngine(bridgeA)
		_ = emSwap.ProbeBridge(context.Background())
		if got := emSwap.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("ABA reattach probe double-counted or dropped residency: got %d, want %d", got, 600*mb)
		}

		// Trigger another failed unload on bridgeA, swap to bridgeB, ABA reattach bridgeA,
		// and recover via authoritative ProbeBridge reporting 0.5B ABSENT -> 0 MB!
		if err := emSwap.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B); err == nil {
			t.Fatal("expected second bridgeA UnloadModelContext to fail")
		}
		emSwap.SetBridgeEngine(bridgeB)
		emSwap.SetBridgeEngine(bridgeA)
		aLoaded.Store(false)
		_ = emSwap.ProbeBridge(context.Background())
		if got := emSwap.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("ABA authoritative absent probe failed to clear retained eviction: got %d, want 0", got)
		}
		if err := emSwap.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
			t.Fatalf("expected bridgeA LoadModel(1.5B) to succeed after absent probe cleared residency, got %v", err)
		}
	})

	t.Run("FailedRollbackUnloadRetainsResidentBudgetUntilCleared", func(t *testing.T) {
		t.Parallel()
		const capMB = int64(1000)

		// Subcase A: Same-gen cancelled LoadModelContext -> rollback UnloadModel fails ->
		// ReservedMemoryBytes drops to 0, ResidentMemoryBytes retains 600 MB, blocking 1.5B
		// until subsequent UnloadModel succeeds.
		loadEntered := make(chan struct{})
		releaseLoad := make(chan struct{})
		var unloadCalls atomic.Int64
		bridge := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridge.loadFn = func(_ context.Context, id edgemodel.ModelID) error {
			if id == edgemodel.ModelTinyText05B {
				close(loadEntered)
				<-releaseLoad
			}
			return nil
		}
		bridge.unloadFn = func(_ context.Context, _ edgemodel.ModelID) error {
			if unloadCalls.Add(1) == 1 {
				return errors.New("rollback unload failed")
			}
			return nil
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       int(capMB),
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(bridge)
		_ = em.ProbeBridge(context.Background())

		loadCtx, cancelLoad := context.WithCancel(context.Background())
		loadErrCh := make(chan error, 1)
		go func() {
			loadErrCh <- em.LoadModelContext(loadCtx, edgemodel.ModelTinyText05B)
		}()
		<-loadEntered
		cancelLoad()
		close(releaseLoad)
		if err := <-loadErrCh; !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}

		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected ReservedMemoryBytes() == 0 after failed rollback, got %d", got)
		}
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("failed rollback unload lost residency: ResidentMemoryBytes() = %d, want %d", got, 600*mb)
		}
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected 1.5B rejected while failed rollback retains 600 MB, got %v", err)
		}

		if err := em.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("recovery UnloadModelContext(0.5B): %v", err)
		}
		if got := em.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("expected ResidentMemoryBytes() == 0 after recovery unload, got %d", got)
		}
		if err := em.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
			t.Fatalf("expected 1.5B load to succeed after recovery unload, got %v", err)
		}

		// Subcase B: Detached rollback (via SetBridgeEngine(B)) fails -> bridgeB 600 MB load blocked ->
		// ABA reattach bridgeA + authoritative absent probe clears retained footprint.
		detLoadEntered := make(chan struct{})
		releaseDetLoad := make(chan struct{})
		bridgeA := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridgeA.loadFn = func(_ context.Context, id edgemodel.ModelID) error {
			if id == edgemodel.ModelTinyText05B {
				close(detLoadEntered)
				<-releaseDetLoad
			}
			return nil
		}
		bridgeA.unloadFn = func(_ context.Context, _ edgemodel.ModelID) error {
			return errors.New("detached rollback unload failed")
		}
		bridgeB := newLifecycleTestBridge(capMB, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})

		emDet := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       int(capMB),
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		emDet.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		emDet.SetBridgeEngine(bridgeA)
		_ = emDet.ProbeBridge(context.Background())

		detErrCh := make(chan error, 1)
		go func() {
			detErrCh <- emDet.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-detLoadEntered

		emDet.SetBridgeEngine(bridgeB)
		_ = emDet.ProbeBridge(context.Background())
		close(releaseDetLoad)
		if err := <-detErrCh; !errors.Is(err, context.Canceled) {
			t.Fatalf("expected detached load superseded with context.Canceled, got %v", err)
		}

		if got := emDet.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected ReservedMemoryBytes() == 0, got %d", got)
		}
		if got := emDet.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("failed detached rollback lost residency: got %d, want %d", got, 600*mb)
		}
		if err := emDet.LoadModel(edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected bridgeB LoadModel(1.5B) rejected while failed detached rollback retains 600 MB, got %v", err)
		}

		// ABA reattach bridgeA + authoritative absent probe clears retained footprint to 0.
		emDet.SetBridgeEngine(bridgeA)
		_ = emDet.ProbeBridge(context.Background())
		if got := emDet.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("expected ResidentMemoryBytes() == 0 after bridgeA absent probe, got %d", got)
		}
		if err := emDet.LoadModel(edgemodel.ModelEdgeChat15B); err != nil {
			t.Fatalf("expected LoadModel(1.5B) to succeed after retained footprint cleared, got %v", err)
		}
	})

	t.Run("StaleProbeStartedBeforeFailedUnloadDoesNotClearRetainedEviction", func(t *testing.T) {
		t.Parallel()
		unloadEntered := make(chan struct{})
		releaseUnload := make(chan struct{})
		probeEntered := make(chan struct{})
		releaseProbe := make(chan struct{})
		var probeSeq atomic.Int64

		bridge := newLifecycleTestBridge(1000, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateLoaded},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		})
		bridge.kind = edgemodel.BackendAppleFM
		bridge.probeFn = func(_ context.Context) (edgemodel.ProbeResult, error) {
			n := probeSeq.Add(1)
			st := edgemodel.ModelStateReady
			var loaded []string
			if n == 1 {
				st = edgemodel.ModelStateLoaded
				loaded = []string{string(edgemodel.ModelTinyText05B)}
			} else if n == 2 {
				// Stale probe starts while UnloadModel is in flight, reports absent, and
				// finishes AFTER UnloadModel fails.
				close(probeEntered)
				<-releaseProbe
			}
			return edgemodel.ProbeResult{
				Reachable: true,
				Backend:   edgemodel.BackendAppleFM,
				Models:    []string{string(edgemodel.ModelTinyText05B), string(edgemodel.ModelEdgeChat15B)},
				ModelDetails: []edgemodel.BridgeModelInfo{
					{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: st},
					{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
				},
				Health: &edgemodel.BridgeHealth{
					Status:       "ok",
					Backend:      edgemodel.BackendAppleFM,
					ThermalState: edgemodel.ThermalNominal,
					LoadedModels: loaded,
				},
			}, nil
		}
		bridge.unloadFn = func(_ context.Context, _ edgemodel.ModelID) error {
			close(unloadEntered)
			<-releaseUnload
			return errors.New("unload failed")
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       1000,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(bridge)
		_ = em.ProbeBridge(context.Background())

		unloadErrCh := make(chan error, 1)
		go func() {
			unloadErrCh <- em.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-unloadEntered

		probeDoneCh := make(chan edgemodel.EngineStatus, 1)
		go func() {
			probeDoneCh <- em.ProbeBridge(context.Background())
		}()
		<-probeEntered

		// UnloadModel fails BEFORE stale ProbeBridge completes.
		close(releaseUnload)
		if err := <-unloadErrCh; err == nil {
			t.Fatal("expected UnloadModelContext to fail")
		}
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("expected 600 MB retained immediately after failed unload, got %d", got)
		}

		// Stale probe completes: MUST NOT clear the newly recorded retained eviction!
		close(releaseProbe)
		<-probeDoneCh
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("stale probe cleared retained eviction: got %d, want %d", got, 600*mb)
		}

		// Fresh post-failure ProbeBridge reporting absent reconciles authoritatively to 0!
		_ = em.ProbeBridge(context.Background())
		if got := em.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("fresh absent probe failed to clear retained eviction: got %d, want 0", got)
		}
	})
}

// nonComparableLifecycleBridge is passed by value (contains slice and func fields,
// so reflect.TypeOf(b).Comparable() == false) to verify non-comparable Engine
// identity, genuine eviction execution, and zero cross-instance key aliasing.
type nonComparableLifecycleBridge struct {
	kind     edgemodel.BackendKind
	details  []edgemodel.BridgeModelInfo
	probeFn  func(context.Context) (edgemodel.ProbeResult, error)
	loadFn   func(context.Context, edgemodel.ModelID) error
	unloadFn func(context.Context, edgemodel.ModelID) error
}

func (b nonComparableLifecycleBridge) Name() edgemodel.BackendKind {
	if b.kind != "" {
		return b.kind
	}
	return edgemodel.BackendAppleFM
}

func (b nonComparableLifecycleBridge) Probe(ctx context.Context) (edgemodel.ProbeResult, error) {
	if b.probeFn != nil {
		return b.probeFn(ctx)
	}
	ids := make([]string, 0, len(b.details))
	loaded := make([]string, 0, len(b.details))
	for _, d := range b.details {
		ids = append(ids, d.ID)
		if d.Status == edgemodel.ModelStateLoaded {
			loaded = append(loaded, d.ID)
		}
	}
	return edgemodel.ProbeResult{
		Reachable:    true,
		Backend:      b.Name(),
		Models:       ids,
		ModelDetails: append([]edgemodel.BridgeModelInfo(nil), b.details...),
		Health: &edgemodel.BridgeHealth{
			Status:       "ok",
			Backend:      b.Name(),
			ThermalState: edgemodel.ThermalNominal,
			LoadedModels: loaded,
		},
	}, nil
}

func (b nonComparableLifecycleBridge) GenerateText(_ context.Context, _ edgemodel.TextRequest) (edgemodel.TextResponse, error) {
	return edgemodel.TextResponse{Text: `{"title":"OK","cleaned_text":"ok"}`, Backend: b.Name()}, nil
}

func (b nonComparableLifecycleBridge) Embed(_ context.Context, texts []string) ([][]float32, error) {
	out := make([][]float32, len(texts))
	for i := range out {
		out[i] = []float32{1, 0}
	}
	return out, nil
}

func (b nonComparableLifecycleBridge) LoadModel(ctx context.Context, id edgemodel.ModelID) error {
	if b.loadFn != nil {
		return b.loadFn(ctx, id)
	}
	return nil
}

func (b nonComparableLifecycleBridge) UnloadModel(ctx context.Context, id edgemodel.ModelID) error {
	if b.unloadFn != nil {
		return b.unloadFn(ctx, id)
	}
	return nil
}

func TestNonComparableBridgeEngineIdentityAndEvictionIsolation(t *testing.T) {
	t.Parallel()

	t.Run("UnloadModelUnloadAllAndRollbackInvokeNonComparableEngine", func(t *testing.T) {
		t.Parallel()
		const capMB = int64(600)
		var unloadCalls atomic.Int64

		bridgeA := nonComparableLifecycleBridge{
			kind: edgemodel.BackendAppleFM,
			details: []edgemodel.BridgeModelInfo{
				{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
				{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
			},
			unloadFn: func(_ context.Context, _ edgemodel.ModelID) error {
				unloadCalls.Add(1)
				return nil
			},
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       int(capMB),
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(bridgeA)
		_ = em.ProbeBridge(context.Background())

		if err := em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("LoadModelContext(0.5B): %v", err)
		}
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("expected 600 MB resident, got %d", got)
		}

		// Explicit UnloadModelContext MUST genuinely invoke bridgeA.UnloadModel!
		if err := em.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("UnloadModelContext(0.5B): %v", err)
		}
		if got := unloadCalls.Load(); got != 1 {
			t.Fatalf("expected bridgeA.UnloadModel invoked once, got %d", got)
		}
		if got := em.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("expected ResidentMemoryBytes() == 0 after unload, got %d", got)
		}

		// Subsequent 600 MB model loads and unloads cleanly via UnloadAllContext.
		if err := em.LoadModelContext(context.Background(), edgemodel.ModelEdgeChat15B); err != nil {
			t.Fatalf("LoadModelContext(1.5B): %v", err)
		}
		if err := em.UnloadAllContext(context.Background()); err != nil {
			t.Fatalf("UnloadAllContext: %v", err)
		}
		if got := unloadCalls.Load(); got != 2 {
			t.Fatalf("expected UnloadAllContext to invoke bridgeA.UnloadModel (total=2), got %d", got)
		}
		if got := em.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("expected ResidentMemoryBytes() == 0 after UnloadAllContext, got %d", got)
		}

		// Cancelled LoadModelContext rollback on a non-comparable engine MUST also invoke UnloadModel.
		loadEntered := make(chan struct{})
		releaseLoad := make(chan struct{})
		var rollbackUnloads atomic.Int64
		bridgeRollback := nonComparableLifecycleBridge{
			kind: edgemodel.BackendAppleFM,
			details: []edgemodel.BridgeModelInfo{
				{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
			},
			loadFn: func(_ context.Context, _ edgemodel.ModelID) error {
				close(loadEntered)
				<-releaseLoad
				return nil
			},
			unloadFn: func(_ context.Context, _ edgemodel.ModelID) error {
				rollbackUnloads.Add(1)
				return nil
			},
		}
		em.SetBridgeEngine(bridgeRollback)
		_ = em.ProbeBridge(context.Background())

		loadCtx, cancel := context.WithCancel(context.Background())
		errCh := make(chan error, 1)
		go func() {
			errCh <- em.LoadModelContext(loadCtx, edgemodel.ModelTinyText05B)
		}()
		<-loadEntered
		cancel()
		close(releaseLoad)
		if err := <-errCh; !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
		if got := rollbackUnloads.Load(); got != 1 {
			t.Fatalf("expected rollback to invoke non-comparable bridge.UnloadModel once, got %d", got)
		}
		if got := em.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("expected ResidentMemoryBytes() == 0 after rollback, got %d", got)
		}
	})

	t.Run("DistinctSameTypeNonComparableEnginesNeverAliasRetainedEvictionsOrBarriers", func(t *testing.T) {
		t.Parallel()
		const capMB = int64(600)
		var (
			aUnloadCalls atomic.Int64
			bLoadCalls   atomic.Int64
		)

		bridgeA := nonComparableLifecycleBridge{
			kind: edgemodel.BackendAppleFM,
			details: []edgemodel.BridgeModelInfo{
				{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
			},
			unloadFn: func(_ context.Context, _ edgemodel.ModelID) error {
				aUnloadCalls.Add(1)
				return errors.New("bridgeA native eviction failed")
			},
		}

		// bridgeB has the EXACT same concrete non-comparable struct type as bridgeA,
		// reporting ModelTinyText05B as Ready (absent from loaded models).
		bridgeB := nonComparableLifecycleBridge{
			kind: edgemodel.BackendAppleFM,
			details: []edgemodel.BridgeModelInfo{
				{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
				{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
			},
			loadFn: func(_ context.Context, _ edgemodel.ModelID) error {
				bLoadCalls.Add(1)
				return nil
			},
		}

		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       int(capMB),
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em.SetBridgeEngine(bridgeA)
		_ = em.ProbeBridge(context.Background())

		if err := em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("bridgeA LoadModelContext(0.5B): %v", err)
		}

		// Failed unload on bridgeA MUST invoke bridgeA.UnloadModel and retain 600 MB!
		if err := em.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B); err == nil {
			t.Fatal("expected bridgeA UnloadModelContext to fail")
		}
		if got := aUnloadCalls.Load(); got != 1 {
			t.Fatalf("expected bridgeA.UnloadModel called once, got %d", got)
		}
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("expected ResidentMemoryBytes() == 600 MB after bridgeA failed unload, got %d", got)
		}

		// Swap to distinct non-comparable instance bridgeB of the EXACT same concrete type
		// and run a reachable ProbeBridge reporting ModelTinyText05B absent.
		em.SetBridgeEngine(bridgeB)
		stB := em.ProbeBridge(context.Background())
		if !stB.BridgeReachable {
			t.Fatal("expected bridgeB reachable")
		}

		// bridgeB's probe MUST NOT alias bridgeA's key or clear bridgeA's retained eviction!
		if got := em.ResidentMemoryBytes(); got != 600*mb {
			t.Fatalf("bridgeB probe aliased and cleared bridgeA retained eviction: got %d, want %d", got, 600*mb)
		}
		if err := em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected bridgeB LoadModel(0.5B) rejected under 600 MB cap while bridgeA retains 600 MB, got %v", err)
		}
		if err := em.LoadModelContext(context.Background(), edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected bridgeB LoadModel(1.5B) rejected under 600 MB cap while bridgeA retains 600 MB, got %v", err)
		}
		if got := bLoadCalls.Load(); got != 0 {
			t.Fatalf("bridgeB.LoadModel must not have been invoked while over cap, got %d calls", got)
		}

		// Subcase: Blocked UnloadModel on non-comparable A + swap to same-type non-comparable B
		// retains A's footprint until A's UnloadModel completes, without aliasing barriers.
		aBlockedEntered := make(chan struct{})
		releaseABlocked := make(chan struct{})
		var b2LoadCalls atomic.Int64

		bridgeA2 := nonComparableLifecycleBridge{
			kind: edgemodel.BackendAppleFM,
			details: []edgemodel.BridgeModelInfo{
				{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateLoaded},
			},
			unloadFn: func(_ context.Context, _ edgemodel.ModelID) error {
				close(aBlockedEntered)
				<-releaseABlocked
				return nil
			},
		}
		bridgeB2 := nonComparableLifecycleBridge{
			kind: edgemodel.BackendAppleFM,
			details: []edgemodel.BridgeModelInfo{
				{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
			},
			loadFn: func(_ context.Context, _ edgemodel.ModelID) error {
				b2LoadCalls.Add(1)
				return nil
			},
		}

		em2 := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       int(capMB),
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em2.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    95,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		em2.SetBridgeEngine(bridgeA2)
		_ = em2.ProbeBridge(context.Background())

		u2ErrCh := make(chan error, 1)
		go func() {
			u2ErrCh <- em2.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-aBlockedEntered

		em2.SetBridgeEngine(bridgeB2)
		_ = em2.ProbeBridge(context.Background())

		// While bridgeA2's unload is blocked, bridgeB2 MUST fail immediately with budget error
		// (not block on bridgeA2's unload barrier via key aliasing, and not bypass cap!).
		if err := em2.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected immediate ErrMemoryBudgetExceeded on bridgeB2 while bridgeA2 unload is blocked, got %v", err)
		}
		if got := b2LoadCalls.Load(); got != 0 {
			t.Fatalf("bridgeB2.LoadModel must not run while bridgeA2 unload holds 600 MB, got %d", got)
		}

		// Once bridgeA2's unload finishes cleanly, residency drops to 0 and bridgeB2 load succeeds!
		close(releaseABlocked)
		if err := <-u2ErrCh; err != nil {
			t.Fatalf("bridgeA2 UnloadModelContext: %v", err)
		}
		if got := em2.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("expected ResidentMemoryBytes() == 0 after bridgeA2 unload finished, got %d", got)
		}
		if err := em2.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("expected bridgeB2 LoadModel(0.5B) to succeed after bridgeA2 finished, got %v", err)
		}
		if got := b2LoadCalls.Load(); got != 1 {
			t.Fatalf("expected bridgeB2.LoadModel called once, got %d", got)
		}
	})
}

type nestedDynamicBridgeState struct {
	unloadCalls atomic.Int64
	loadCalls   atomic.Int64
	failUnload  atomic.Bool
}

// nestedDynamicBridge is a value-receiver Engine whose static reflect.Type is
// comparable (struct of interfaces, float64, and pointer), while its runtime
// values can contain uncomparable dynamic types ([]int, func()) or NaN.
type nestedDynamicBridge struct {
	payload any
	arr     [1]any
	score   float64
	state   *nestedDynamicBridgeState
}

func (b nestedDynamicBridge) Name() edgemodel.BackendKind { return edgemodel.BackendAppleFM }

func (b nestedDynamicBridge) Probe(_ context.Context) (edgemodel.ProbeResult, error) {
	return edgemodel.ProbeResult{
		Reachable: true,
		Backend:   edgemodel.BackendAppleFM,
		Models:    []string{string(edgemodel.ModelTinyText05B), string(edgemodel.ModelEdgeChat15B)},
		ModelDetails: []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 600, Status: edgemodel.ModelStateReady},
		},
		Health: &edgemodel.BridgeHealth{
			Status:       "ok",
			Backend:      edgemodel.BackendAppleFM,
			ThermalState: edgemodel.ThermalNominal,
		},
	}, nil
}

func (b nestedDynamicBridge) GenerateText(_ context.Context, _ edgemodel.TextRequest) (edgemodel.TextResponse, error) {
	return edgemodel.TextResponse{Text: `{"title":"OK","cleaned_text":"ok"}`, Backend: edgemodel.BackendAppleFM}, nil
}

func (b nestedDynamicBridge) Embed(_ context.Context, texts []string) ([][]float32, error) {
	out := make([][]float32, len(texts))
	for i := range out {
		out[i] = []float32{1, 0}
	}
	return out, nil
}

func (b nestedDynamicBridge) LoadModel(_ context.Context, _ edgemodel.ModelID) error {
	b.state.loadCalls.Add(1)
	return nil
}

func (b nestedDynamicBridge) UnloadModel(_ context.Context, _ edgemodel.ModelID) error {
	b.state.unloadCalls.Add(1)
	if b.state.failUnload.Load() {
		return errors.New("nested dynamic bridge unload failed")
	}
	return nil
}

func TestNestedRuntimeUncomparableAndNaNBridgeEnginesNeverPanicOrAlias(t *testing.T) {
	t.Parallel()
	const capMB = int64(600)

	cases := []struct {
		name  string
		makeA func(*nestedDynamicBridgeState) nestedDynamicBridge
		makeB func(*nestedDynamicBridgeState) nestedDynamicBridge
	}{
		{
			name: "InterfacePayloadSlice",
			makeA: func(s *nestedDynamicBridgeState) nestedDynamicBridge {
				return nestedDynamicBridge{payload: []int{1}, state: s}
			},
			makeB: func(s *nestedDynamicBridgeState) nestedDynamicBridge {
				return nestedDynamicBridge{payload: []int{1}, state: s}
			},
		},
		{
			name: "InterfacePayloadFunc",
			makeA: func(s *nestedDynamicBridgeState) nestedDynamicBridge {
				return nestedDynamicBridge{payload: func() {}, state: s}
			},
			makeB: func(s *nestedDynamicBridgeState) nestedDynamicBridge {
				return nestedDynamicBridge{payload: func() {}, state: s}
			},
		},
		{
			name: "ArrayOfAnyHoldingFunc",
			makeA: func(s *nestedDynamicBridgeState) nestedDynamicBridge {
				return nestedDynamicBridge{arr: [1]any{func() {}}, state: s}
			},
			makeB: func(s *nestedDynamicBridgeState) nestedDynamicBridge {
				return nestedDynamicBridge{arr: [1]any{func() {}}, state: s}
			},
		},
		{
			name: "InterfacePayloadNaN",
			makeA: func(s *nestedDynamicBridgeState) nestedDynamicBridge {
				return nestedDynamicBridge{payload: math.NaN(), state: s}
			},
			makeB: func(s *nestedDynamicBridgeState) nestedDynamicBridge {
				return nestedDynamicBridge{payload: math.NaN(), state: s}
			},
		},
		{
			name: "DirectFloat64NaNField",
			makeA: func(s *nestedDynamicBridgeState) nestedDynamicBridge {
				return nestedDynamicBridge{score: math.NaN(), state: s}
			},
			makeB: func(s *nestedDynamicBridgeState) nestedDynamicBridge {
				return nestedDynamicBridge{score: math.NaN(), state: s}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			stateA := &nestedDynamicBridgeState{}
			stateB := &nestedDynamicBridgeState{}
			bridgeA := tc.makeA(stateA)
			bridgeB := tc.makeB(stateB)

			// Confirm the test fixture statically passes reflect.Type.Comparable().
			if !reflect.TypeOf(bridgeA).Comparable() {
				t.Fatalf("expected static reflect.TypeOf(bridgeA).Comparable() == true")
			}

			em := edgemodel.New(config.EdgeAIPreferences{
				Enabled:           true,
				Backend:           "auto",
				MaxMemoryMB:       int(capMB),
				MinBatteryPercent: 20,
				ThermalGuard:      "balanced",
			})
			em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
				BatteryPercent:    95,
				AvailableMemoryMB: 4096,
				Thermal:           edgemodel.ThermalNominal,
			}})

			em.SetBridgeEngine(bridgeA)
			stA := em.ProbeBridge(context.Background())
			if !stA.BridgeReachable {
				t.Fatal("expected bridgeA reachable")
			}

			// Load + explicit UnloadModelContext MUST not panic and MUST invoke bridgeA.UnloadModel.
			if err := em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B); err != nil {
				t.Fatalf("LoadModelContext(0.5B): %v", err)
			}
			if got := em.ResidentMemoryBytes(); got != 600*mb {
				t.Fatalf("expected 600 MB resident, got %d", got)
			}
			if err := em.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B); err != nil {
				t.Fatalf("UnloadModelContext(0.5B): %v", err)
			}
			if got := stateA.unloadCalls.Load(); got != 1 {
				t.Fatalf("expected bridgeA.UnloadModel called once, got %d", got)
			}
			if got := em.ResidentMemoryBytes(); got != 0 {
				t.Fatalf("expected ResidentMemoryBytes() == 0 after unload, got %d", got)
			}

			// Load + UnloadAllContext MUST not panic and MUST invoke bridgeA.UnloadModel.
			if err := em.LoadModelContext(context.Background(), edgemodel.ModelEdgeChat15B); err != nil {
				t.Fatalf("LoadModelContext(1.5B): %v", err)
			}
			if err := em.UnloadAllContext(context.Background()); err != nil {
				t.Fatalf("UnloadAllContext: %v", err)
			}
			if got := stateA.unloadCalls.Load(); got != 2 {
				t.Fatalf("expected UnloadAllContext to invoke bridgeA.UnloadModel (total=2), got %d", got)
			}
			if got := em.ResidentMemoryBytes(); got != 0 {
				t.Fatalf("expected ResidentMemoryBytes() == 0 after UnloadAllContext, got %d", got)
			}

			// Failed unload on bridgeA retains 600 MB; swapping to bridgeB of the same type
			// and probing bridgeB (absent) MUST NOT panic or clear bridgeA's retained eviction!
			if err := em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B); err != nil {
				t.Fatalf("reload LoadModelContext(0.5B): %v", err)
			}
			stateA.failUnload.Store(true)
			if err := em.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B); err == nil {
				t.Fatal("expected bridgeA UnloadModelContext to fail")
			}
			if got := stateA.unloadCalls.Load(); got != 3 {
				t.Fatalf("expected bridgeA.UnloadModel called 3 times, got %d", got)
			}
			if got := em.ResidentMemoryBytes(); got != 600*mb {
				t.Fatalf("expected 600 MB retained after bridgeA failed unload, got %d", got)
			}

			em.SetBridgeEngine(bridgeB)
			stB := em.ProbeBridge(context.Background())
			if !stB.BridgeReachable {
				t.Fatal("expected bridgeB reachable")
			}
			if got := em.ResidentMemoryBytes(); got != 600*mb {
				t.Fatalf("bridgeB probe aliased or cleared bridgeA retained eviction: got %d, want %d", got, 600*mb)
			}
			if err := em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
				t.Fatalf("expected bridgeB LoadModel(0.5B) rejected under 600 MB cap, got %v", err)
			}
			if got := stateB.loadCalls.Load(); got != 0 {
				t.Fatalf("bridgeB.LoadModel must not run while bridgeA retains 600 MB, got %d", got)
			}
		})
	}
}

func TestBridgeModelBytesFailClosedInCumulativeReservationsAndPreserveBaseline(t *testing.T) {
	baselineCatalog := edgemodel.DefaultCatalog()
	wantTinyBaseline := findProfile(t, baselineCatalog, edgemodel.ModelTinyText05B).MemoryBytes
	wantChatBaseline := findProfile(t, baselineCatalog, edgemodel.ModelEdgeChat15B).MemoryBytes

	newEngine := func(maxMemMB int) *edgemodel.EdgeModel {
		em := edgemodel.New(config.EdgeAIPreferences{
			Enabled:           true,
			Backend:           "auto",
			MaxMemoryMB:       maxMemMB,
			MinBatteryPercent: 20,
			ThermalGuard:      "balanced",
		})
		em.SetTelemetryProvider(&dynamicTelemetry{tel: edgemodel.DeviceTelemetry{
			BatteryPercent:    90,
			AvailableMemoryMB: 4096,
			Thermal:           edgemodel.ThermalNominal,
		}})
		return em
	}

	t.Run("NegativeMemoryMBFailsClosedWithoutMutatingBaseline", func(t *testing.T) {
		em := newEngine(1024)
		bridge := newLifecycleTestBridge(1024, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: -100, Status: edgemodel.ModelStateReady},
		})
		em.SetBridgeEngine(bridge)
		st := em.ProbeBridge(context.Background())
		if got := findProfile(t, st.Models, edgemodel.ModelTinyText05B).MemoryBytes; got != math.MaxInt64 {
			t.Fatalf("expected active negative-footprint status to fail closed with MaxInt64, got %d", got)
		}
		if err := em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected LoadModelContext fail-closed with ErrMemoryBudgetExceeded, got %v", err)
		}
		if got := bridge.loadCallCount.Load(); got != 0 {
			t.Fatalf("bridge.LoadModel must not be called on negative MemoryMB, got %d", got)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected 0 reserved bytes after rejected load, got %d", got)
		}

		// Close clears bridge memory overrides without mutating catalog baselines.
		if err := em.Close(); err != nil {
			t.Fatalf("Close(): %v", err)
		}
		stClosed := em.Status()
		if got := findProfile(t, stClosed.Models, edgemodel.ModelTinyText05B).MemoryBytes; got != wantTinyBaseline {
			t.Fatalf("catalog baseline mutated after Close: got %d, want %d", got, wantTinyBaseline)
		}
		if dec := em.EvaluateBudget(edgemodel.ModelTinyText05B); !dec.Allowed || dec.Degraded {
			t.Fatalf("expected EvaluateBudget allowed on builtin fallback after Close, got %+v", dec)
		}
		if err := em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("expected LoadModelContext builtin fallback to succeed after Close, got %v", err)
		}
	})

	t.Run("OversizedBridgeFootprintEnforcedAcrossInFlightResidentAndFailedUnload", func(t *testing.T) {
		em := newEngine(1024)
		// Bridge reports 700 MB for 0.5B (catalog baseline is 480 MB) and 500 MB for 1.5B.
		// Catalog baseline 480 + 500 = 980 MB would fit under 1024 MB, whereas the
		// bridge-reported 700 + 500 = 1200 MB must fail closed.
		bridge := newLifecycleTestBridge(1024, []edgemodel.BridgeModelInfo{
			{ID: string(edgemodel.ModelTinyText05B), MemoryMB: 700, Status: edgemodel.ModelStateReady},
			{ID: string(edgemodel.ModelEdgeChat15B), MemoryMB: 500, Status: edgemodel.ModelStateReady},
		})

		loadStarted := make(chan struct{})
		releaseLoad := make(chan struct{})
		bridge.loadFn = func(_ context.Context, id edgemodel.ModelID) error {
			if id == edgemodel.ModelTinyText05B {
				close(loadStarted)
				<-releaseLoad
			}
			return nil
		}
		var failUnload atomic.Bool
		bridge.unloadFn = func(_ context.Context, _ edgemodel.ModelID) error {
			if failUnload.Load() {
				return errors.New("eviction failed")
			}
			return nil
		}

		em.SetBridgeEngine(bridge)
		st := em.ProbeBridge(context.Background())
		if got := findProfile(t, st.Models, edgemodel.ModelTinyText05B).MemoryBytes; got != 700*mb {
			t.Fatalf("expected 700 MB bridge footprint in Status, got %d", got)
		}

		loadErrCh := make(chan error, 1)
		go func() {
			loadErrCh <- em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-loadStarted

		if got := em.ReservedMemoryBytes(); got != 700*mb {
			t.Fatalf("expected 700 MB in-flight reservation from bridge footprint, got %d", got)
		}
		if err := em.LoadModelContext(context.Background(), edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected concurrent 1.5B load blocked while 700 MB 0.5B is in-flight, got %v", err)
		}
		if got := bridge.loadCallCount.Load(); got != 1 {
			t.Fatalf("expected only 0.5B LoadModel invoked, got %d calls", got)
		}

		close(releaseLoad)
		if err := <-loadErrCh; err != nil {
			t.Fatalf("LoadModelContext(0.5B): %v", err)
		}
		if got := em.ReservedMemoryBytes(); got != 0 {
			t.Fatalf("expected 0 reserved bytes after load completion, got %d", got)
		}
		if got := em.ResidentMemoryBytes(); got != 700*mb {
			t.Fatalf("expected 700 MB resident footprint after load completion, got %d", got)
		}
		if err := em.LoadModelContext(context.Background(), edgemodel.ModelEdgeChat15B); !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected 1.5B load blocked by 700 MB resident 0.5B footprint, got %v", err)
		}

		// Failed unload must retain the 700 MB bridge footprint, not the 480 MB catalog baseline.
		failUnload.Store(true)
		if err := em.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B); err == nil {
			t.Fatal("expected UnloadModelContext(0.5B) to fail")
		}
		if got := em.ResidentMemoryBytes(); got != 700*mb {
			t.Fatalf("expected failed unload to retain 700 MB bridge footprint, got %d", got)
		}

		// Clean eviction followed by disconnect must preserve untouched catalog baselines.
		failUnload.Store(false)
		if err := em.UnloadModelContext(context.Background(), edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("recovery UnloadModelContext(0.5B): %v", err)
		}
		if got := em.ResidentMemoryBytes(); got != 0 {
			t.Fatalf("expected 0 resident bytes after recovery unload, got %d", got)
		}

		em.SetBridgeEngine(nil)
		stDisconnected := em.Status()
		if got := findProfile(t, stDisconnected.Models, edgemodel.ModelTinyText05B).MemoryBytes; got != wantTinyBaseline {
			t.Fatalf("0.5B catalog baseline mutated after disconnect: got %d, want %d", got, wantTinyBaseline)
		}
		if got := findProfile(t, stDisconnected.Models, edgemodel.ModelEdgeChat15B).MemoryBytes; got != wantChatBaseline {
			t.Fatalf("1.5B catalog baseline mutated after disconnect: got %d, want %d", got, wantChatBaseline)
		}
		if err := em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("expected builtin fallback LoadModelContext after disconnect, got %v", err)
		}
	})

	t.Run("MidLoadNegativeMemoryMBProbeTriggersRollbackAndPreservesBaseline", func(t *testing.T) {
		em := newEngine(1024)
		var reportedMB atomic.Int64
		reportedMB.Store(480)

		bridge := newLifecycleTestBridge(1024, nil)
		bridge.probeFn = func(_ context.Context) (edgemodel.ProbeResult, error) {
			return edgemodel.ProbeResult{
				Reachable: true,
				Backend:   edgemodel.BackendLlamaCpp,
				Models:    []string{string(edgemodel.ModelTinyText05B)},
				ModelDetails: []edgemodel.BridgeModelInfo{
					{ID: string(edgemodel.ModelTinyText05B), MemoryMB: int(reportedMB.Load()), Status: edgemodel.ModelStateReady},
				},
			}, nil
		}

		loadStarted := make(chan struct{})
		releaseLoad := make(chan struct{})
		bridge.loadFn = func(_ context.Context, _ edgemodel.ModelID) error {
			close(loadStarted)
			<-releaseLoad
			return nil
		}

		em.SetBridgeEngine(bridge)
		if st := em.ProbeBridge(context.Background()); !st.BridgeReachable {
			t.Fatal("expected initial bridge probe reachable")
		}

		loadErrCh := make(chan error, 1)
		go func() {
			loadErrCh <- em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B)
		}()
		<-loadStarted

		// Mid-load probe updates bridgeModelBytes to negative (fail-closed MaxInt64).
		reportedMB.Store(-100)
		_ = em.ProbeBridge(context.Background())

		close(releaseLoad)
		if err := <-loadErrCh; !errors.Is(err, edgemodel.ErrMemoryBudgetExceeded) {
			t.Fatalf("expected mid-load negative MemoryMB to roll back with ErrMemoryBudgetExceeded, got %v", err)
		}

		bridge.mu.Lock()
		unloads := bridge.unloadCalls
		bridge.mu.Unlock()
		if unloads != 1 {
			t.Fatalf("expected rollback UnloadModel called once, got %d", unloads)
		}
		if em.ReservedMemoryBytes() != 0 || em.ResidentMemoryBytes() != 0 {
			t.Fatalf("expected 0 reserved/resident bytes after rollback, got rsv=%d res=%d", em.ReservedMemoryBytes(), em.ResidentMemoryBytes())
		}

		if err := em.Close(); err != nil {
			t.Fatalf("Close(): %v", err)
		}
		if got := findProfile(t, em.Status().Models, edgemodel.ModelTinyText05B).MemoryBytes; got != wantTinyBaseline {
			t.Fatalf("catalog baseline mutated after mid-load rollback + Close: got %d, want %d", got, wantTinyBaseline)
		}
		if err := em.LoadModelContext(context.Background(), edgemodel.ModelTinyText05B); err != nil {
			t.Fatalf("expected builtin fallback LoadModelContext after Close, got %v", err)
		}
	})
}
