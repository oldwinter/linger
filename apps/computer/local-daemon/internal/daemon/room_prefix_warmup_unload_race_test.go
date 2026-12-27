package daemon

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type omlxRaceTestBackend struct {
	mu               sync.Mutex
	modelID          string
	piModel          string
	loaded           bool
	snapshotCalls    int
	gateSnapshotCall int
	snapshotCaptured chan struct{}
	snapshotRelease  chan struct{}
	unloadStart      chan struct{}
	unloadGate       chan struct{}
	unloadOnce       sync.Once
}

func (b *omlxRaceTestBackend) Name() string { return "omlx" }

func (b *omlxRaceTestBackend) Snapshot(ctx context.Context, now time.Time) (wire.LocalModelsSnapshot, []localmodels.DirectPiModelSpec, error) {
	b.mu.Lock()
	b.snapshotCalls++
	callNum := b.snapshotCalls
	loaded := b.loaded
	modelID := b.modelID
	piModel := b.piModel
	gateCall := b.gateSnapshotCall
	capturedCh := b.snapshotCaptured
	releaseCh := b.snapshotRelease
	b.mu.Unlock()

	if gateCall > 0 && callNum == gateCall {
		if capturedCh != nil {
			select {
			case <-capturedCh:
			default:
				close(capturedCh)
			}
		}
		if releaseCh != nil {
			select {
			case <-releaseCh:
			case <-ctx.Done():
				return wire.LocalModelsSnapshot{}, nil, ctx.Err()
			}
		}
	}

	state := "idle"
	var endpoint *wire.LocalModelEndpoint
	if loaded {
		state = "loaded"
		endpoint = &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18799/v1"}
	}
	snap := wire.LocalModelsSnapshot{
		Available:  true,
		ObservedAt: now.UTC().Format(time.RFC3339Nano),
		Models: []wire.LocalModel{
			{
				ID:            modelID,
				Name:          modelID,
				PiModel:       piModel,
				Engine:        localmodels.EngineOMLX,
				State:         state,
				ContextTokens: 65536,
				MemoryBytes:   4 << 30,
				Endpoint:      endpoint,
			},
		},
	}
	return snap, nil, nil
}

func (b *omlxRaceTestBackend) Healthy(context.Context) bool                  { return true }
func (b *omlxRaceTestBackend) SupportsNativeJSONSchema(wire.LocalModel) bool { return true }
func (b *omlxRaceTestBackend) Close(context.Context) error                   { return nil }
func (b *omlxRaceTestBackend) HandlesModel(row wire.LocalModel) bool         { return row.ID == b.modelID }
func (b *omlxRaceTestBackend) IsModelPinned(string) bool                     { return false }
func (b *omlxRaceTestBackend) UnloadModel(ctx context.Context, id string) error {
	if b.unloadStart != nil {
		b.unloadOnce.Do(func() { close(b.unloadStart) })
	}
	if b.unloadGate != nil {
		select {
		case <-b.unloadGate:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	b.mu.Lock()
	if id == b.modelID {
		b.loaded = false
	}
	b.mu.Unlock()
	return nil
}

func TestRoomPrefixWarmupVsUnloadIdleModelsRace(t *testing.T) {
	t.Run("debounced_room_warmup_cancelled_by_unload_idle_models", func(t *testing.T) {
		const (
			modelID = "omlx-qwen"
			piModel = "local/omlx-qwen"
		)
		backend := &omlxRaceTestBackend{
			modelID:     modelID,
			piModel:     piModel,
			loaded:      true,
			unloadStart: make(chan struct{}),
			unloadGate:  make(chan struct{}),
		}
		var (
			teardownCalls              atomic.Int32
			warmupCalls                atomic.Int32
			sawPendingUnloadDuringWarm atomic.Bool
			invalidatedMu              sync.Mutex
			invalidatedModels          []string
			daemonRef                  atomic.Pointer[Daemon]
		)
		lib := localmodels.New(localmodels.Options{
			StateDirectory: t.TempDir(),
			ActionTimeout:  3 * time.Second,
			Backends:       []localmodels.LocalModelBackend{backend},
			BeforeModelTeardown: func() {
				teardownCalls.Add(1)
				if d := daemonRef.Load(); d != nil {
					d.InvalidateRoomPrefixWarmups()
				}
			},
			OnPrefixWarmupInvalidated: func(gotPiModel string) {
				invalidatedMu.Lock()
				invalidatedModels = append(invalidatedModels, gotPiModel)
				invalidatedMu.Unlock()
			},
		})
		t.Cleanup(lib.Close)

		snap := lib.Refresh(t.Context())
		if !snap.Available || len(snap.Models) != 1 || snap.Models[0].State != "loaded" {
			t.Fatalf("unexpected initial oMLX snapshot: %+v", snap)
		}
		// Reset any initial refresh invalidations (WarmupOMLXPrefix is nil) so
		// assertions strictly reflect UnloadIdleModels.
		invalidatedMu.Lock()
		invalidatedModels = nil
		invalidatedMu.Unlock()
		teardownCalls.Store(0)

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.LocalModels = lib
			opts.WarmupRoomPrefix = func(_ context.Context, _ RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				if lib.HasPendingUnload() {
					sawPendingUnloadDuringWarm.Store(true)
				}
				return 1840, nil
			}
		})
		daemonRef.Store(f.daemon)
		f.daemon.roomWarmupDebounce = 40 * time.Millisecond

		omlxSpec := f.spec
		omlxSpec.Model = piModel
		omlxSpec.LocalEngine = localmodels.EngineOMLX
		omlxSpec.ThinkingLevel = "low"
		omlxSpec.ContextWindow = 65536
		f.daemon.operationResolver = piRoomWarmupResolver{spec: omlxSpec}

		cmd := piProviderPrepareCmdWithModel("prep-omlx-unload-race", "agent-1", "room-omlx-unload", piModel, true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		waitForProviderPrepared(t, f.stream, "prep-omlx-unload-race")

		// Confirm the debounced Layer-2 Room warmup slot is armed before unload starts.
		deadline := time.Now().Add(2 * time.Second)
		for {
			f.daemon.roomWarmupMu.Lock()
			armed := f.daemon.roomWarmupActive.cancel != nil
			f.daemon.roomWarmupMu.Unlock()
			if armed {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("debounced Room warmup slot did not arm")
			}
			time.Sleep(2 * time.Millisecond)
		}

		// Start UnloadIdleModels while debounced Room warmup is pending.
		reportCh := make(chan localmodels.IdleModelUnloadReport, 1)
		go func() {
			reportCh <- lib.UnloadIdleModels(t.Context(), modelID)
		}()

		select {
		case <-backend.unloadStart:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for UnloadIdleModels to enter backend.UnloadModel")
		}

		// Wait past the debounce interval while unload is still in flight; the
		// cancelled Room warmup must exit without touching the backend.
		f.daemon.roomWarmupWG.Wait()
		close(backend.unloadGate)

		var report localmodels.IdleModelUnloadReport
		select {
		case report = <-reportCh:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for UnloadIdleModels to complete")
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		if teardownCalls.Load() < 1 {
			t.Fatalf("BeforeModelTeardown calls = %d, want >= 1", teardownCalls.Load())
		}
		invalidatedMu.Lock()
		gotInvalidated := append([]string(nil), invalidatedModels...)
		invalidatedMu.Unlock()
		if len(gotInvalidated) != 1 || gotInvalidated[0] != piModel {
			t.Fatalf("OnPrefixWarmupInvalidated = %v, want [%q]", gotInvalidated, piModel)
		}
		if warmupCalls.Load() != 0 {
			t.Fatalf("warmupCalls during unload = %d, want 0", warmupCalls.Load())
		}
		if sawPendingUnloadDuringWarm.Load() {
			t.Fatal("sawPendingUnloadDuringWarmup = true, want false")
		}
		f.daemon.roomWarmupMu.Lock()
		_, poisoned := f.daemon.roomWarmupWarmed[piModel]
		f.daemon.roomWarmupMu.Unlock()
		if poisoned {
			t.Fatalf("roomWarmupWarmed[%q] was poisoned during unload", piModel)
		}
		if report.Confirmed != 1 || report.Failed != 0 || report.SkippedBusy != 0 {
			t.Fatalf("UnloadIdleModels report = %+v, want Confirmed=1 Failed=0 SkippedBusy=0", report)
		}
	})

	t.Run("checked_lease_rejects_room_warmup_firing_during_unload", func(t *testing.T) {
		const (
			modelID = "omlx-qwen-checked"
			piModel = "local/omlx-qwen-checked"
		)
		backend := &omlxRaceTestBackend{
			modelID:     modelID,
			piModel:     piModel,
			loaded:      true,
			unloadStart: make(chan struct{}),
			unloadGate:  make(chan struct{}),
		}
		var (
			warmupCalls                atomic.Int32
			sawPendingUnloadDuringWarm atomic.Bool
		)
		// Deliberately omit BeforeModelTeardown to prove AcquireUseChecked inside
		// runRoomPrefixWarmup independently rejects an unloading model even if
		// a warmup goroutine fires past debounce while unloading is active.
		lib := localmodels.New(localmodels.Options{
			StateDirectory: t.TempDir(),
			ActionTimeout:  3 * time.Second,
			Backends:       []localmodels.LocalModelBackend{backend},
		})
		t.Cleanup(lib.Close)
		lib.Refresh(t.Context())

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.LocalModels = lib
			opts.WarmupRoomPrefix = func(_ context.Context, _ RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				if lib.HasPendingUnload() {
					sawPendingUnloadDuringWarm.Store(true)
				}
				return 1840, nil
			}
		})
		f.daemon.roomWarmupDebounce = 5 * time.Millisecond

		reportCh := make(chan localmodels.IdleModelUnloadReport, 1)
		go func() {
			reportCh <- lib.UnloadIdleModels(t.Context(), modelID)
		}()
		select {
		case <-backend.unloadStart:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for UnloadIdleModels to reserve unload")
		}

		// Directly schedule a Room warmup while l.unloading[modelID] is active
		// and row.State is still "loaded". Use a cold-session spec so
		// runRoomPrefixWarmup actually reaches acquireLocalModelUseChecked.
		checkedSpec := f.spec
		checkedSpec.Model = piModel
		checkedSpec.LocalEngine = localmodels.EngineOMLX
		if f.daemon.executor.PiSessionHasHistory(checkedSpec) {
			close(backend.unloadGate)
			t.Fatal("expected cold session spec so runRoomPrefixWarmup reaches AcquireUseChecked")
		}
		var checkedLeaseCalls atomic.Int32
		checkedLib := &checkedLeaseSpyLibrary{
			Library: lib,
			onChecked: func() {
				checkedLeaseCalls.Add(1)
			},
		}
		f.daemon.localModels = checkedLib

		contextKey := `["meta","agent-1","room","room-checked"]`
		target := roomPrefixWarmupTarget{
			agentID:     "agent-1",
			roomID:      "room-checked",
			contextKey:  contextKey,
			fingerprint: "fp-checked",
			spec:        checkedSpec,
			req: RoomPrefixWarmupRequest{
				Model:        piModel,
				Engine:       localmodels.EngineOMLX,
				WorkingDir:   f.workDir,
				SystemPrompt: "Room instructions",
			},
		}
		warmCtx, cancel, gen, ok := f.daemon.scheduleRoomPrefixWarmupSlot(target, 0, 1)
		if !ok {
			close(backend.unloadGate)
			t.Fatal("scheduleRoomPrefixWarmupSlot unexpectedly returned false")
		}
		go f.daemon.runRoomPrefixWarmup(warmCtx, cancel, gen, 0, target, f.daemon.warmupRoomPrefix)
		f.daemon.roomWarmupWG.Wait()

		close(backend.unloadGate)
		report := <-reportCh

		if checkedLeaseCalls.Load() != 1 {
			t.Fatalf("AcquireUseChecked calls = %d, want 1", checkedLeaseCalls.Load())
		}
		if warmupCalls.Load() != 0 {
			t.Fatalf("warmupCalls while model unloading = %d, want 0", warmupCalls.Load())
		}
		if sawPendingUnloadDuringWarm.Load() {
			t.Fatal("sawPendingUnloadDuringWarmup = true, want false")
		}
		f.daemon.roomWarmupMu.Lock()
		_, poisoned := f.daemon.roomWarmupWarmed[piModel]
		f.daemon.roomWarmupMu.Unlock()
		if poisoned {
			t.Fatalf("roomWarmupWarmed[%q] was poisoned despite rejected checked lease", piModel)
		}
		if report.Confirmed != 1 || report.Failed != 0 {
			t.Fatalf("UnloadIdleModels report = %+v, want Confirmed=1 Failed=0", report)
		}
	})
}

func TestRoomPrefixWarmupInvalidatedMidFlightDoesNotPoisonCache(t *testing.T) {
	t.Run("in_flight_room_warmup_invalidated_mid_request_never_poisons_cache", func(t *testing.T) {
		const (
			modelID = "omlx-qwen-midflight"
			piModel = "local/omlx-qwen-midflight"
		)
		backend := &omlxRaceTestBackend{
			modelID: modelID,
			piModel: piModel,
			loaded:  true,
		}
		var daemonRef atomic.Pointer[Daemon]
		lib := localmodels.New(localmodels.Options{
			StateDirectory: t.TempDir(),
			ActionTimeout:  3 * time.Second,
			Backends:       []localmodels.LocalModelBackend{backend},
			BeforeModelTeardown: func() {
				if d := daemonRef.Load(); d != nil {
					d.InvalidateRoomPrefixWarmups()
				}
			},
		})
		t.Cleanup(lib.Close)
		lib.Refresh(t.Context())

		warmupEntered := make(chan struct{})
		ctxCanceled := make(chan struct{})
		releaseWarmup := make(chan struct{})
		var (
			enteredOnce  sync.Once
			canceledOnce sync.Once
			releaseOnce  sync.Once
		)
		unblockWarmup := func() { releaseOnce.Do(func() { close(releaseWarmup) }) }
		t.Cleanup(unblockWarmup)

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.LocalModels = lib
			opts.WarmupRoomPrefix = func(ctx context.Context, _ RoomPrefixWarmupRequest) (int, error) {
				enteredOnce.Do(func() { close(warmupEntered) })
				go func() {
					<-ctx.Done()
					canceledOnce.Do(func() { close(ctxCanceled) })
				}()
				<-releaseWarmup
				// Deliberately return success even after ctx cancellation to prove
				// the generation fence prevents poisoning roomWarmupWarmed.
				return 1840, nil
			}
		})
		daemonRef.Store(f.daemon)
		f.daemon.roomWarmupDebounce = 5 * time.Millisecond

		omlxSpec := f.spec
		omlxSpec.Model = piModel
		omlxSpec.LocalEngine = localmodels.EngineOMLX
		omlxSpec.ThinkingLevel = "low"
		omlxSpec.ContextWindow = 65536
		f.daemon.operationResolver = piRoomWarmupResolver{spec: omlxSpec}

		cmd := piProviderPrepareCmdWithModel("prep-omlx-midflight", "agent-1", "room-midflight", piModel, true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		waitForProviderPrepared(t, f.stream, "prep-omlx-midflight")

		select {
		case <-warmupEntered:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for Room warmup to enter WarmupRoomPrefix")
		}

		// While WarmupRoomPrefix runs, the checked lease must protect the model
		// from concurrent idle unload.
		if got := lib.ActiveInferenceLeaseCount(); got != 1 {
			t.Fatalf("ActiveInferenceLeaseCount during WarmupRoomPrefix = %d, want 1", got)
		}
		busyRep := lib.UnloadIdleModels(t.Context(), modelID)
		if busyRep.Confirmed != 0 || busyRep.SkippedBusy != 1 {
			t.Fatalf("UnloadIdleModels during active leased warmup = %+v, want Confirmed=0 SkippedBusy=1", busyRep)
		}

		// Invalidate mid-flight and wait for ctx cancellation before letting the
		// warmup handler return a racing positive token count.
		f.daemon.InvalidateRoomPrefixWarmups()
		select {
		case <-ctxCanceled:
		case <-time.After(3 * time.Second):
			t.Fatal("InvalidateRoomPrefixWarmups did not cancel in-flight warmup context")
		}

		unblockWarmup()
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		if got := lib.ActiveInferenceLeaseCount(); got != 0 {
			t.Fatalf("ActiveInferenceLeaseCount after invalidated warmup = %d, want 0", got)
		}
		f.daemon.roomWarmupMu.Lock()
		_, poisoned := f.daemon.roomWarmupWarmed[piModel]
		f.daemon.roomWarmupMu.Unlock()
		if poisoned {
			t.Fatalf("roomWarmupWarmed[%q] was poisoned by mid-flight invalidated warmup", piModel)
		}
	})

	t.Run("release_triggered_invalidation_before_cache_record_never_poisons_cache", func(t *testing.T) {
		const piModel = "local/omlx-qwen-release-handoff"
		var (
			releaseCalls atomic.Int32
			daemonRef    atomic.Pointer[Daemon]
		)
		checkedLib := &checkedLeaseHookLibrary{
			engine: localmodels.EngineOMLX,
			acquireChecked: func(model string) (string, func(), bool) {
				return model, func() {
					releaseCalls.Add(1)
					// Simulate dispatchIdleHandoff firing BeforeModelTeardown on
					// the final lease 1 -> 0 transition (e.g. deferred upgrade).
					if d := daemonRef.Load(); d != nil {
						d.InvalidateRoomPrefixWarmups()
					}
				}, true
			},
		}

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.LocalModels = checkedLib
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				return 1500, nil
			}
		})
		daemonRef.Store(f.daemon)
		f.daemon.roomWarmupDebounce = 5 * time.Millisecond

		omlxSpec := f.spec
		omlxSpec.Model = piModel
		omlxSpec.LocalEngine = localmodels.EngineOMLX
		f.daemon.operationResolver = piRoomWarmupResolver{spec: omlxSpec}

		cmd := piProviderPrepareCmdWithModel("prep-omlx-release-handoff", "agent-1", "room-release-handoff", piModel, true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		waitForProviderPrepared(t, f.stream, "prep-omlx-release-handoff")
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		if releaseCalls.Load() != 1 {
			t.Fatalf("checked lease release calls = %d, want 1", releaseCalls.Load())
		}
		f.daemon.roomWarmupMu.Lock()
		_, poisoned := f.daemon.roomWarmupWarmed[piModel]
		f.daemon.roomWarmupMu.Unlock()
		if poisoned {
			t.Fatalf("roomWarmupWarmed[%q] was poisoned after lease-release teardown invalidation", piModel)
		}
	})
}

type checkedLeaseHookLibrary struct {
	engine         string
	acquireChecked func(piModel string) (string, func(), bool)
}

func (l *checkedLeaseHookLibrary) Act(context.Context, localmodels.Action, time.Time) (*wire.LocalModelActionRefusal, bool) {
	return nil, true
}
func (l *checkedLeaseHookLibrary) Refresh(context.Context) wire.LocalModelsSnapshot {
	return wire.LocalModelsSnapshot{}
}
func (l *checkedLeaseHookLibrary) EnsureLoaded(context.Context, string) error   { return nil }
func (l *checkedLeaseHookLibrary) WillLoad(string) bool                         { return false }
func (l *checkedLeaseHookLibrary) IsStandbyModel(string) bool                   { return false }
func (l *checkedLeaseHookLibrary) IsLoadedHealthy(context.Context, string) bool { return true }
func (l *checkedLeaseHookLibrary) AcquireUse(piModel string) func() {
	_, rel, _ := l.AcquireUseChecked(piModel)
	return rel
}
func (l *checkedLeaseHookLibrary) AcquireUseChecked(piModel string) (string, func(), bool) {
	if l.acquireChecked != nil {
		return l.acquireChecked(piModel)
	}
	return piModel, func() {}, true
}
func (l *checkedLeaseHookLibrary) PiModelContextWindow(string) int          { return 65536 }
func (l *checkedLeaseHookLibrary) PiModelEffectiveContextWindow(string) int { return 65536 }
func (l *checkedLeaseHookLibrary) EngineForModel(string) string             { return l.engine }

type checkedLeaseSpyLibrary struct {
	*localmodels.Library
	onChecked func()
}

func (s *checkedLeaseSpyLibrary) AcquireUseChecked(piModel string) (string, func(), bool) {
	if s.onChecked != nil {
		s.onChecked()
	}
	return s.Library.AcquireUseChecked(piModel)
}

func TestRoomPrefixWarmupDeniedAfterStaleRefreshLandsPostUnload(t *testing.T) {
	const (
		modelID = "omlx-stale-refresh-daemon"
		piModel = "local/omlx-stale-refresh-daemon"
	)
	backend := &omlxRaceTestBackend{
		modelID:          modelID,
		piModel:          piModel,
		loaded:           true,
		gateSnapshotCall: 2,
		snapshotCaptured: make(chan struct{}),
		snapshotRelease:  make(chan struct{}),
	}
	lib := localmodels.New(localmodels.Options{
		StateDirectory: t.TempDir(),
		ActionTimeout:  3 * time.Second,
		Backends:       []localmodels.LocalModelBackend{backend},
	})
	t.Cleanup(lib.Close)

	initial := lib.Refresh(t.Context())
	if !initial.Available || len(initial.Models) != 1 || initial.Models[0].State != "loaded" {
		t.Fatalf("unexpected initial oMLX snapshot: %+v", initial)
	}

	// Capture a slow Refresh reading loaded=true BEFORE UnloadIdleModels runs.
	staleDone := make(chan wire.LocalModelsSnapshot, 1)
	go func() {
		staleDone <- lib.Refresh(t.Context())
	}()

	select {
	case <-backend.snapshotCaptured:
	case <-time.After(3 * time.Second):
		close(backend.snapshotRelease)
		t.Fatal("timed out waiting for slow Refresh to capture loaded state")
	}

	// Unload completes and flips backend.loaded=false while slow Refresh is held.
	report := lib.UnloadIdleModels(t.Context(), modelID)
	if report.Confirmed != 1 || report.Failed != 0 || report.SkippedBusy != 0 {
		close(backend.snapshotRelease)
		t.Fatalf("UnloadIdleModels = %+v, want Confirmed=1 Failed=0 SkippedBusy=0", report)
	}

	// Release slow Refresh; it must NOT overwrite confirmed idle back to loaded.
	close(backend.snapshotRelease)
	var staleCommitted wire.LocalModelsSnapshot
	select {
	case staleCommitted = <-staleDone:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for stale Refresh to finish")
	}
	if len(staleCommitted.Models) != 1 || staleCommitted.Models[0].State != "idle" {
		t.Fatalf("stale Refresh committed models = %+v, want state=idle", staleCommitted.Models)
	}
	if _, rel, ok := lib.AcquireUseChecked(piModel); ok {
		rel()
		t.Fatalf("AcquireUseChecked(%q) = true after stale Refresh post-unload, want false", piModel)
	}

	// Now drive Layer-2 Room warmup against the unloaded library and prove
	// AcquireUseChecked denies the lease and roomWarmupWarmed is never poisoned.
	var (
		warmupCalls       atomic.Int32
		checkedLeaseCalls atomic.Int32
	)
	f := newPiRoomWarmupFixture(t, func(opts *Options) {
		opts.LocalModels = &checkedLeaseSpyLibrary{
			Library: lib,
			onChecked: func() {
				checkedLeaseCalls.Add(1)
			},
		}
		opts.WarmupRoomPrefix = func(_ context.Context, _ RoomPrefixWarmupRequest) (int, error) {
			warmupCalls.Add(1)
			return 1840, nil
		}
	})
	f.daemon.roomWarmupDebounce = 5 * time.Millisecond

	checkedSpec := f.spec
	checkedSpec.Model = piModel
	checkedSpec.LocalEngine = localmodels.EngineOMLX
	target := roomPrefixWarmupTarget{
		agentID:     "agent-1",
		roomID:      "room-stale-refresh",
		contextKey:  `["meta","agent-1","room","room-stale-refresh"]`,
		fingerprint: "fp-stale-refresh",
		spec:        checkedSpec,
		req: RoomPrefixWarmupRequest{
			Model:        piModel,
			Engine:       localmodels.EngineOMLX,
			WorkingDir:   f.workDir,
			SystemPrompt: "Room instructions",
		},
	}
	warmCtx, cancel, gen, ok := f.daemon.scheduleRoomPrefixWarmupSlot(target, 0, 1)
	if !ok {
		t.Fatal("scheduleRoomPrefixWarmupSlot unexpectedly returned false")
	}
	go f.daemon.runRoomPrefixWarmup(warmCtx, cancel, gen, 0, target, f.daemon.warmupRoomPrefix)
	f.daemon.roomWarmupWG.Wait()

	if checkedLeaseCalls.Load() != 1 {
		t.Fatalf("AcquireUseChecked calls = %d, want 1", checkedLeaseCalls.Load())
	}
	if warmupCalls.Load() != 0 {
		t.Fatalf("WarmupRoomPrefix calls after fenced stale Refresh = %d, want 0", warmupCalls.Load())
	}
	f.daemon.roomWarmupMu.Lock()
	_, poisoned := f.daemon.roomWarmupWarmed[piModel]
	f.daemon.roomWarmupMu.Unlock()
	if poisoned {
		t.Fatalf("roomWarmupWarmed[%q] was poisoned after fenced stale Refresh", piModel)
	}
}
