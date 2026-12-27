package daemon

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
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

func makeRoomWarmupUpgradeStatusJSON(modelID, piModel, state string, upgradeAvailable bool) []byte {
	row := map[string]any{
		"id":             modelID,
		"name":           modelID,
		"description":    "Test model.",
		"quant":          "Q4_K_M",
		"pi_model":       piModel,
		"engine":         "polystrata",
		"engine_label":   "PolyStrata 0.2.20 · CUDA",
		"state":          state,
		"context_tokens": 65536,
		"download_bytes": uint64(4 << 30),
		"memory_bytes":   uint64(4 << 30),
		"concurrency":    1,
		"pool":           "unified",
		"fit":            "unified",
		"availability":   map[string]any{"downloadable": true},
		"engine_update": map[string]any{
			"available":   upgradeAvailable,
			"upgradeable": upgradeAvailable,
		},
	}
	if state == "loaded" {
		row["endpoint"] = map[string]any{
			"base_url":      "http://127.0.0.1:18911/v1",
			"gateway_model": "localmodels-library/" + modelID,
		}
	}
	doc := map[string]any{
		"schema":       "localmodels.library-status/v1",
		"tool_version": "0.9.0",
		"observed_at":  "2026-12-27T08:00:00Z",
		"host": map[string]any{
			"platform":        "linux",
			"arch":            "x86_64",
			"os_label":        "Ubuntu 24.04",
			"engine_label":    "PolyStrata",
			"ram_total_bytes": uint64(24 << 30),
			"disk_free_bytes": uint64(500 << 30),
			"gpus":            []any{},
		},
		"pools": []any{
			map[string]any{"id": "unified", "kind": "unified", "total_bytes": uint64(24 << 30), "used_bytes": uint64(0), "holders": []any{}},
		},
		"models": []any{row},
	}
	raw, _ := json.Marshal(doc)
	return raw
}

func newRoomWarmupFakeUpgradeTool(t *testing.T, modelID, mode string) (*localmodels.Tool, string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell upgrade fixture runs on Unix")
	}
	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	baseDir := filepath.Join(root, "models")
	modDir := filepath.Join(root, "site")
	for _, dir := range []string{stateDir, baseDir, modDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	manifest := `{"schemaVersion":1,"version":"0.2.10","compatibility":{"cliContract":"3.2"},"capabilities":{"engineUpgrade":"1.0","library":"2.1"}}`
	if err := os.WriteFile(filepath.Join(modDir, "tool.json"), []byte(manifest), 0o600); err != nil {
		t.Fatal(err)
	}
	scriptPath := filepath.Join(root, "fake-upgrade-localmodels.sh")
	script := `#!/bin/sh
state="$LOCALMODELS_STATE"
verb="$6"
case "$verb" in
  status)
    [ -f "$state/status.json" ] || exit 1
    if [ -f "$state/status-hold" ]; then
      printf '1' > "$state/status-read"
      i=0
      while [ -f "$state/status-hold" ] && [ "$i" -lt 1500 ]; do
        sleep 0.01
        i=$((i + 1))
      done
    fi
    cat "$state/status.json"
    exit 0
    ;;
  upgrade)
    model="` + modelID + `"
    mode="` + mode + `"
    if [ "$mode" = "force_idle" ]; then
      printf '{"schema":"localmodels.library-upgrade-event/v1","event":"plan","models":[{"model_id":"%s"}]}\n' "$model"
      printf '{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.21","total_bytes":100}\n'
      printf '1' > "$state/upgrade-staging"
      i=0
      while [ -f "$state/upgrade-hold" ] && [ "$i" -lt 1500 ]; do
        sleep 0.01
        i=$((i + 1))
      done
      printf '{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"%s","was_loaded":true}\n' "$model"
      printf '{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"%s","ok":true,"was_loaded":true,"rolled_back":false}\n' "$model"
      printf '{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":["%s"],"failed":[],"rolled_back":[]}\n' "$model"
      if [ -f "$state/status-after.json" ]; then
        cp "$state/status-after.json" "$state/status.json"
      fi
      exit 0
    fi
    if [ "$mode" = "deferred_fail" ]; then
      for arg in "$@"; do
        if [ "$arg" = "--stage-only" ]; then
          printf '{"schema":"localmodels.library-upgrade-event/v1","event":"stage_start","engine_tag":"polystrata-0.2.21","total_bytes":100}\n'
          printf '{"schema":"localmodels.library-upgrade-event/v1","event":"stage_done","engine_tag":"polystrata-0.2.21","ok":true}\n'
          printf '{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":true,"upgraded":[],"failed":[],"rolled_back":[]}\n'
          exit 0
        fi
      done
      printf '{"schema":"localmodels.library-upgrade-event/v1","event":"model_swap_start","model_id":"%s","was_loaded":true}\n' "$model"
      printf '{"schema":"localmodels.library-upgrade-event/v1","event":"model_done","model_id":"%s","ok":false,"was_loaded":true,"rolled_back":false,"code":"ENGINE_START_FAILED","detail":"swap failed"}\n' "$model"
      printf '{"schema":"localmodels.library-upgrade-event/v1","event":"result","ok":false,"upgraded":[],"failed":["%s"],"rolled_back":[]}\n' "$model"
      if [ -f "$state/status-after.json" ]; then
        cp "$state/status-after.json" "$state/status.json"
      fi
      exit 1
    fi
    exit 2
    ;;
  *)
    exit 2
    ;;
esac
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	return &localmodels.Tool{
		Python:          scriptPath,
		ModuleDirectory: modDir,
		StateDirectory:  stateDir,
		BaseDirectory:   baseDir,
	}, stateDir
}

func TestRoomPrefixWarmupDeniedDuringForcedIdleUpgradeAndDeferredFailedSwap(t *testing.T) {
	t.Run("forced_upgrade_from_idle_cached_state_blocks_real_room_warmup_during_staging", func(t *testing.T) {
		const (
			modelID = "poly-force-idle-room"
			piModel = "local/poly-force-idle-room"
		)
		tool, stateDir := newRoomWarmupFakeUpgradeTool(t, modelID, "force_idle")
		if err := os.WriteFile(filepath.Join(stateDir, "status.json"), makeRoomWarmupUpgradeStatusJSON(modelID, piModel, "idle", true), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(stateDir, "status-after.json"), makeRoomWarmupUpgradeStatusJSON(modelID, piModel, "loaded", false), 0o600); err != nil {
			t.Fatal(err)
		}
		holdPath := filepath.Join(stateDir, "upgrade-hold")
		if err := os.WriteFile(holdPath, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		releaseHold := func() { _ = os.Remove(holdPath) }
		t.Cleanup(releaseHold)

		var (
			teardownCalls    atomic.Int32
			invalidatedCalls atomic.Int32
			warmupCalls      atomic.Int32
			daemonRef        atomic.Pointer[Daemon]
		)
		lib := localmodels.New(localmodels.Options{
			Tool:             tool,
			Environment:      map[string]string{"PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: 10 * time.Millisecond,
			BeforeModelTeardown: func() {
				teardownCalls.Add(1)
				if d := daemonRef.Load(); d != nil {
					d.InvalidateRoomPrefixWarmups()
				}
			},
			OnPrefixWarmupInvalidated: func(got string) {
				if got == piModel {
					invalidatedCalls.Add(1)
				}
			},
		})
		t.Cleanup(lib.Close)

		lib.Refresh(t.Context())
		teardownCalls.Store(0)
		invalidatedCalls.Store(0)

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.LocalModels = lib
			opts.WarmupRoomPrefix = func(_ context.Context, _ RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 1840, nil
			}
		})
		daemonRef.Store(f.daemon)
		f.daemon.roomWarmupDebounce = 5 * time.Millisecond
		allCachedFalse := false
		f.daemon.probeRoomWarmupCaps = func(context.Context, string) localmodels.PolyStrataWarmupCapabilities {
			return localmodels.PolyStrataWarmupCapabilities{
				Probed:                 true,
				EphemeralTransactional: true,
				AllCached:              &allCachedFalse,
			}
		}

		refusal, answered := lib.Act(t.Context(), localmodels.Action{
			Name:           localmodels.ActionUpgradeEngine,
			Model:          modelID,
			ForceTerminate: true,
		}, time.Now().Add(5*time.Second))
		if !answered || refusal != nil {
			releaseHold()
			t.Fatalf("Act(forced upgrade from idle cache) = (%+v, %v), want accepted", refusal, answered)
		}
		if teardownCalls.Load() < 1 || invalidatedCalls.Load() < 1 {
			releaseHold()
			t.Fatalf("pre-spawn hooks = (teardown=%d, invalidated=%d), want >= 1 each", teardownCalls.Load(), invalidatedCalls.Load())
		}

		// Flip status to loaded mid-staging and run a real Room warmup; the
		// pre-spawn barrier must deny the lease and keep roomWarmupWarmed empty.
		if err := os.WriteFile(filepath.Join(stateDir, "status.json"), makeRoomWarmupUpgradeStatusJSON(modelID, piModel, "loaded", true), 0o600); err != nil {
			releaseHold()
			t.Fatal(err)
		}
		lib.Refresh(t.Context())

		spec := f.spec
		spec.Model = piModel
		spec.LocalEngine = "polystrata"
		target := roomPrefixWarmupTarget{
			agentID:     "agent-1",
			roomID:      "room-force-idle",
			contextKey:  `["meta","agent-1","room","room-force-idle"]`,
			fingerprint: "fp-force-idle",
			spec:        spec,
			req: RoomPrefixWarmupRequest{
				Model:        piModel,
				Engine:       "polystrata",
				WorkingDir:   f.workDir,
				SystemPrompt: "Room instructions",
			},
		}
		warmCtx, cancel, gen, ok := f.daemon.scheduleRoomPrefixWarmupSlot(target, 0, 1)
		if !ok {
			releaseHold()
			t.Fatal("scheduleRoomPrefixWarmupSlot unexpectedly returned false")
		}
		go f.daemon.runRoomPrefixWarmup(warmCtx, cancel, gen, 0, target, f.daemon.warmupRoomPrefix)
		f.daemon.roomWarmupWG.Wait()

		if got := warmupCalls.Load(); got != 0 {
			releaseHold()
			t.Fatalf("WarmupRoomPrefix calls during forced staging = %d, want 0", got)
		}
		f.daemon.roomWarmupMu.Lock()
		_, cached := f.daemon.roomWarmupWarmed[piModel]
		f.daemon.roomWarmupMu.Unlock()
		if cached {
			releaseHold()
			t.Fatalf("roomWarmupWarmed[%q] was cached during forced staging from idle state", piModel)
		}

		releaseHold()
		deadline := time.Now().Add(5 * time.Second)
		for lib.HasPendingUnload() && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		if lib.HasPendingUnload() {
			t.Fatal("HasPendingUnload remained true after forced upgrade completed")
		}
	})

	t.Run("deferred_upgrade_failed_swap_blocks_real_room_warmup_until_idle_refresh_commits", func(t *testing.T) {
		const (
			modelID = "poly-deferred-fail-room"
			piModel = "local/poly-deferred-fail-room"
		)
		tool, stateDir := newRoomWarmupFakeUpgradeTool(t, modelID, "deferred_fail")
		if err := os.WriteFile(filepath.Join(stateDir, "status.json"), makeRoomWarmupUpgradeStatusJSON(modelID, piModel, "loaded", true), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(stateDir, "status-after.json"), makeRoomWarmupUpgradeStatusJSON(modelID, piModel, "idle", true), 0o600); err != nil {
			t.Fatal(err)
		}

		var (
			warmupCalls atomic.Int32
			daemonRef   atomic.Pointer[Daemon]
		)
		lib := localmodels.New(localmodels.Options{
			Tool:             tool,
			Environment:      map[string]string{"PATH": os.Getenv("PATH")},
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: 10 * time.Millisecond,
			BeforeModelTeardown: func() {
				if d := daemonRef.Load(); d != nil {
					d.InvalidateRoomPrefixWarmups()
				}
			},
		})
		t.Cleanup(lib.Close)

		snap := lib.Refresh(t.Context())
		if !snap.Available || len(snap.Models) != 1 || snap.Models[0].State != "loaded" {
			t.Fatalf("initial snapshot = %+v, want loaded", snap)
		}

		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.LocalModels = lib
			opts.WarmupRoomPrefix = func(_ context.Context, _ RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 1840, nil
			}
		})
		daemonRef.Store(f.daemon)
		f.daemon.roomWarmupDebounce = 5 * time.Millisecond
		allCachedFalse := false
		f.daemon.probeRoomWarmupCaps = func(context.Context, string) localmodels.PolyStrataWarmupCapabilities {
			return localmodels.PolyStrataWarmupCapabilities{
				Probed:                 true,
				EphemeralTransactional: true,
				AllCached:              &allCachedFalse,
			}
		}

		// Hold an active lease so ActionUpgradeEngine with DeferUntilIdle queues.
		_, releaseLease, ok := lib.AcquireUseChecked(piModel)
		if !ok {
			t.Fatal("AcquireUseChecked failed")
		}
		refusal, answered := lib.Act(t.Context(), localmodels.Action{
			Name:           localmodels.ActionUpgradeEngine,
			Model:          modelID,
			DeferUntilIdle: true,
		}, time.Now().Add(5*time.Second))
		if !answered || refusal != nil {
			releaseLease()
			t.Fatalf("Act(deferred upgrade) = (%+v, %v), want accepted", refusal, answered)
		}

		// Hold the post-failed-swap Refresh BEFORE commit.
		statusHold := filepath.Join(stateDir, "status-hold")
		if err := os.WriteFile(statusHold, []byte("1"), 0o600); err != nil {
			releaseLease()
			t.Fatal(err)
		}
		releaseStatusHold := func() { _ = os.Remove(statusHold) }
		t.Cleanup(releaseStatusHold)

		releaseLease()

		deadline := time.Now().Add(5 * time.Second)
		for {
			if _, err := os.Stat(filepath.Join(stateDir, "status-read")); err == nil {
				break
			}
			if time.Now().After(deadline) {
				releaseStatusHold()
				t.Fatal("timed out waiting for post-failed-swap Refresh to reach status-hold")
			}
			time.Sleep(10 * time.Millisecond)
		}

		// Drive a real Room warmup in the exact post-failure, pre-idle-commit
		// window: the lease barrier MUST block it and prevent caching.
		spec := f.spec
		spec.Model = piModel
		spec.LocalEngine = "polystrata"
		target := roomPrefixWarmupTarget{
			agentID:     "agent-1",
			roomID:      "room-deferred-fail",
			contextKey:  `["meta","agent-1","room","room-deferred-fail"]`,
			fingerprint: "fp-deferred-fail",
			spec:        spec,
			req: RoomPrefixWarmupRequest{
				Model:        piModel,
				Engine:       "polystrata",
				WorkingDir:   f.workDir,
				SystemPrompt: "Room instructions",
			},
		}
		warmCtx, cancel, gen, schedOK := f.daemon.scheduleRoomPrefixWarmupSlot(target, 0, 1)
		if !schedOK {
			releaseStatusHold()
			t.Fatal("scheduleRoomPrefixWarmupSlot unexpectedly returned false")
		}
		go f.daemon.runRoomPrefixWarmup(warmCtx, cancel, gen, 0, target, f.daemon.warmupRoomPrefix)
		f.daemon.roomWarmupWG.Wait()

		if got := warmupCalls.Load(); got != 0 {
			releaseStatusHold()
			t.Fatalf("WarmupRoomPrefix calls before idle Refresh committed = %d, want 0", got)
		}
		f.daemon.roomWarmupMu.Lock()
		_, cached := f.daemon.roomWarmupWarmed[piModel]
		f.daemon.roomWarmupMu.Unlock()
		if cached {
			releaseStatusHold()
			t.Fatalf("roomWarmupWarmed[%q] was cached after failed deferred swap before idle Refresh committed", piModel)
		}

		releaseStatusHold()
		deadline = time.Now().Add(5 * time.Second)
		for lib.HasPendingUnload() && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		if lib.HasPendingUnload() {
			t.Fatal("HasPendingUnload remained true after failed deferred swap settled")
		}
	})
}
