package daemon

import (
	"context"
	"encoding/json"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

type delayedReceiptStream struct {
	*fakeStream
	pausePrepareID string
	paused         chan struct{}
	release        chan struct{}
	once           sync.Once
}

func (s *delayedReceiptStream) Send(ctx context.Context, event protocol.Event) error {
	if event.Type == protocol.EventProviderPrepared && s.pausePrepareID != "" {
		var payload map[string]any
		if json.Unmarshal(event.Payload, &payload) == nil && payload["prepare_id"] == s.pausePrepareID {
			s.once.Do(func() { close(s.paused) })
			<-s.release
		}
	}
	return s.fakeStream.Send(ctx, event)
}

type stagedPrepareBackend struct {
	calls           atomic.Int32
	firstStarted    chan struct{}
	firstCanceled   chan struct{}
	releaseFirstEnd chan struct{}
}

func (b *stagedPrepareBackend) Start(ctx context.Context, _ string, _ native.RunSpec) (*native.Run, error) {
	if b.calls.Add(1) == 1 {
		close(b.firstStarted)
		<-ctx.Done()
		close(b.firstCanceled)
		<-b.releaseFirstEnd
		events := make(chan native.Event)
		outcome := make(chan native.Outcome, 1)
		close(events)
		outcome <- native.Outcome{Status: "failed", Error: "canceled"}
		close(outcome)
		return &native.Run{Events: events, Outcome: outcome}, nil
	}
	events := make(chan native.Event)
	outcome := make(chan native.Outcome, 1)
	close(events)
	outcome <- native.Outcome{Status: "completed", Parked: true}
	close(outcome)
	return &native.Run{Events: events, Outcome: outcome}, nil
}

func TestUpdateDrainInterruptRecoveryRestoresRoomWarmupAndNegativeProbeCache(t *testing.T) {
	t.Parallel()

	t.Run("forced update rollback restores warmup and negative capability cache", func(t *testing.T) {
		var (
			warmupCalls atomic.Int32
			probeCalls  atomic.Int32
			returnNeg   atomic.Bool
			baseSpec    provider.OperationSpec
		)
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.OperationResolver = roomWarmupResolverFunc(func(_ context.Context, cmd protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
				spec := baseSpec
				spec.SystemPrompt = "Cold room instructions for " + cmd.ExecutionContextKey
				return spec, nil
			})
			opts.ProbeRoomWarmupCapabilities = func(context.Context, string) localmodels.RoomWarmupPlan {
				probeCalls.Add(1)
				if returnNeg.Load() {
					return localmodels.RoomWarmupPlan{Probed: true, Reason: "ephemeral_warmup_unsupported"}
				}
				return roomAllowedFixture()
			}
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 512, nil
			}
		})
		baseSpec = f.spec
		f.daemon.touchParkedResident = func(string, string) bool { return true }

		if !f.daemon.BeginUpdateDrain(UpdateInstallShutdownReason) {
			t.Fatal("BeginUpdateDrain returned false")
		}
		intCtx, cancelInt := context.WithTimeout(t.Context(), 2*time.Second)
		defer cancelInt()
		f.daemon.InterruptForUpdate(intCtx, UpdateInstallShutdownReason)

		f.daemon.roomWarmupMu.Lock()
		closedDuringDrain := f.daemon.roomWarmupClosed
		suspendedDuringDrain := f.daemon.roomWarmupSuspended
		f.daemon.roomWarmupMu.Unlock()
		if closedDuringDrain {
			t.Fatal("InterruptForUpdate must suspend rather than permanently close room prefix warmup")
		}
		if !suspendedDuringDrain {
			t.Fatal("expected roomWarmupSuspended=true while update-interrupt drain is active")
		}

		if !f.daemon.EndUpdateDrain() {
			t.Fatal("EndUpdateDrain after InterruptForUpdate returned false")
		}

		if f.daemon.IsDraining() {
			t.Fatal("expected draining=false after rollback")
		}
		f.daemon.admissionMu.Lock()
		closing := f.daemon.closing
		f.daemon.admissionMu.Unlock()
		if closing {
			t.Fatal("expected closing=false after rollback")
		}
		f.daemon.roomWarmupMu.Lock()
		closed := f.daemon.roomWarmupClosed
		suspended := f.daemon.roomWarmupSuspended
		f.daemon.roomWarmupMu.Unlock()
		if closed || suspended {
			t.Fatalf("after rollback roomWarmupClosed=%t roomWarmupSuspended=%t, want false/false", closed, suspended)
		}

		for i, roomID := range []string{"room-after-rollback-1", "room-after-rollback-2"} {
			prepID := "prep-after-rollback-" + string(rune('a'+i))
			cmd := piProviderPrepareCmd(prepID, "agent-1", roomID, true)
			if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
				t.Fatalf("handleProviderPrepare(%s): %v", roomID, err)
			}
			waitForProviderPrepared(t, f.stream, prepID)
			f.daemon.preparationWG.Wait()
			f.daemon.roomWarmupWG.Wait()
		}

		if got := warmupCalls.Load(); got != 2 {
			t.Fatalf("post-rollback cold room warmups = %d/2, want 2/2", got)
		}

		// Negative capability probe must cache after rollback (probed once, not twice).
		probeCalls.Store(0)
		returnNeg.Store(true)
		_ = f.daemon.probeRoomWarmupCapabilities(t.Context(), "localmodels/qwen3-32b")
		_ = f.daemon.probeRoomWarmupCapabilities(t.Context(), "localmodels/qwen3-32b")
		if got := probeCalls.Load(); got != 1 {
			t.Fatalf("negative capability probes after rollback = %d, want 1 (cached)", got)
		}
	})

	t.Run("soft drain preserves warmup availability", func(t *testing.T) {
		var (
			warmupCalls atomic.Int32
			baseSpec    provider.OperationSpec
		)
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.OperationResolver = roomWarmupResolverFunc(func(_ context.Context, cmd protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
				spec := baseSpec
				spec.SystemPrompt = "Soft drain room instructions for " + cmd.ExecutionContextKey
				return spec, nil
			})
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 512, nil
			}
		})
		baseSpec = f.spec
		f.daemon.touchParkedResident = func(string, string) bool { return true }

		if !f.daemon.BeginUpdateDrain(UpdateInstallShutdownReason) {
			t.Fatal("BeginUpdateDrain returned false")
		}
		if !f.daemon.EndUpdateDrain() {
			t.Fatal("EndUpdateDrain returned false")
		}

		for i, roomID := range []string{"room-soft-1", "room-soft-2"} {
			prepID := "prep-soft-" + string(rune('a'+i))
			cmd := piProviderPrepareCmd(prepID, "agent-1", roomID, true)
			if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
				t.Fatalf("handleProviderPrepare(%s): %v", roomID, err)
			}
			waitForProviderPrepared(t, f.stream, prepID)
			f.daemon.preparationWG.Wait()
			f.daemon.roomWarmupWG.Wait()
		}
		if got := warmupCalls.Load(); got != 2 {
			t.Fatalf("post-soft-drain warmups = %d/2, want 2/2", got)
		}
	})

	t.Run("in-flight warmup canceled and lease released during interrupt then restored", func(t *testing.T) {
		var (
			activeLeases atomic.Int32
			warmupCalls  atomic.Int32
			baseSpec     provider.OperationSpec
		)
		warmupStarted := make(chan struct{}, 1)
		warmupCanceled := make(chan struct{}, 1)
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.LocalModels = fakePolyStrataLibrary{
				engine: "polystrata",
				onAcquireUse: func(string) func() {
					activeLeases.Add(1)
					var once sync.Once
					return func() {
						once.Do(func() { activeLeases.Add(-1) })
					}
				},
			}
			opts.OperationResolver = roomWarmupResolverFunc(func(_ context.Context, cmd protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
				spec := baseSpec
				spec.SystemPrompt = "In-flight room instructions for " + cmd.ExecutionContextKey
				return spec, nil
			})
			opts.WarmupRoomPrefix = func(ctx context.Context, _ RoomPrefixWarmupRequest) (int, error) {
				call := warmupCalls.Add(1)
				if call == 1 {
					warmupStarted <- struct{}{}
					<-ctx.Done()
					warmupCanceled <- struct{}{}
					return 0, ctx.Err()
				}
				return 512, nil
			}
		})
		baseSpec = f.spec
		f.daemon.touchParkedResident = func(string, string) bool { return true }

		cmd1 := piProviderPrepareCmd("prep-inflight-1", "agent-1", "room-inflight-cancel", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd1); err != nil {
			t.Fatal(err)
		}
		select {
		case <-warmupStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("in-flight warmup did not start")
		}
		if got := activeLeases.Load(); got != 1 {
			t.Fatalf("active local model leases during warmup = %d, want 1", got)
		}

		intCtx, cancelInt := context.WithTimeout(t.Context(), 2*time.Second)
		defer cancelInt()
		f.daemon.InterruptForUpdate(intCtx, UpdateInstallShutdownReason)
		select {
		case <-warmupCanceled:
		case <-time.After(2 * time.Second):
			t.Fatal("in-flight warmup was not canceled by InterruptForUpdate")
		}
		if got := activeLeases.Load(); got != 0 {
			t.Fatalf("active local model leases after InterruptForUpdate = %d, want 0", got)
		}
		if got := f.daemon.activeRoomWarmupCount(); got != 0 {
			t.Fatalf("activeRoomWarmupCount after InterruptForUpdate = %d, want 0", got)
		}

		// Recovery re-enables warmup and warms new cold rooms cleanly.
		if !f.daemon.EndUpdateDrain() {
			t.Fatal("EndUpdateDrain returned false")
		}
		for i, roomID := range []string{"room-recovered-1", "room-recovered-2"} {
			prepID := "prep-recovered-" + string(rune('a'+i))
			cmd := piProviderPrepareCmd(prepID, "agent-1", roomID, true)
			if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
				t.Fatal(err)
			}
			waitForProviderPrepared(t, f.stream, prepID)
			f.daemon.preparationWG.Wait()
			f.daemon.roomWarmupWG.Wait()
		}
		if got := warmupCalls.Load(); got != 3 {
			t.Fatalf("total warmup calls (1 canceled + 2 recovered) = %d, want 3", got)
		}
		if got := activeLeases.Load(); got != 0 {
			t.Fatalf("active local model leases after recovery = %d, want 0", got)
		}
	})

	t.Run("terminal shutdown never revived by EndUpdateDrain or BeginUpdateInterrupt", func(t *testing.T) {
		var (
			warmupCalls atomic.Int32
			baseSpec    provider.OperationSpec
		)
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.OperationResolver = roomWarmupResolverFunc(func(_ context.Context, cmd protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
				spec := baseSpec
				spec.SystemPrompt = "Terminal shutdown room instructions for " + cmd.ExecutionContextKey
				return spec, nil
			})
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 512, nil
			}
		})
		baseSpec = f.spec
		f.daemon.touchParkedResident = func(string, string) bool { return true }

		// Run terminal shutdown concurrently with EndUpdateDrain attempts.
		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			f.daemon.DrainWithReason(DesktopQuitStopTasksReason)
		}()
		go func() {
			defer wg.Done()
			for range 10 {
				_ = f.daemon.EndUpdateDrain()
			}
		}()
		wg.Wait()

		if f.daemon.EndUpdateDrain() {
			t.Fatal("EndUpdateDrain returned true after terminal DrainWithReason")
		}
		if _, ok := f.daemon.BeginUpdateInterrupt(UpdateInstallShutdownReason); ok {
			t.Fatal("BeginUpdateInterrupt succeeded after terminal DrainWithReason")
		}
		if !f.daemon.IsDraining() {
			t.Fatal("expected draining=true after terminal shutdown")
		}
		f.daemon.admissionMu.Lock()
		closing := f.daemon.closing
		f.daemon.admissionMu.Unlock()
		if !closing {
			t.Fatal("expected closing=true after terminal shutdown")
		}
		f.daemon.roomWarmupMu.Lock()
		closed := f.daemon.roomWarmupClosed
		f.daemon.roomWarmupMu.Unlock()
		if !closed {
			t.Fatal("expected roomWarmupClosed=true after terminal shutdown")
		}

		cmd := piProviderPrepareCmd("prep-after-terminal", "agent-1", "room-after-terminal", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmd); err != nil {
			t.Fatal(err)
		}
		receipt := waitForProviderPrepared(t, f.stream, "prep-after-terminal")
		if receipt["outcome"] != "not_eligible" {
			t.Fatalf("prepare outcome after terminal shutdown = %v, want not_eligible", receipt["outcome"])
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()
		if got := warmupCalls.Load(); got != 0 {
			t.Fatalf("warmupCalls after terminal shutdown = %d, want 0", got)
		}
	})

	t.Run("stale WaitForUpdateInterrupt epoch exits immediately after EndUpdateDrain", func(t *testing.T) {
		f := newPiRoomWarmupFixture(t, nil)
		epoch, ok := f.daemon.BeginUpdateInterrupt(UpdateInstallShutdownReason)
		if !ok || epoch == 0 {
			t.Fatalf("BeginUpdateInterrupt = (%d, %t), want (>0, true)", epoch, ok)
		}
		if !f.daemon.EndUpdateDrain() {
			t.Fatal("EndUpdateDrain returned false")
		}
		// Even with an uncanceled context and active model invoke, stale epoch must return immediately.
		f.daemon.modelInvokeMu.Lock()
		f.daemon.modelInvokes["blocking-invoke"] = &modelInvoke{}
		f.daemon.modelInvokeMu.Unlock()
		defer func() {
			f.daemon.modelInvokeMu.Lock()
			delete(f.daemon.modelInvokes, "blocking-invoke")
			f.daemon.modelInvokeMu.Unlock()
		}()

		done := make(chan struct{})
		go func() {
			defer close(done)
			f.daemon.WaitForUpdateInterrupt(t.Context(), epoch)
		}()
		select {
		case <-done:
		case <-time.After(time.Second):
			t.Fatal("stale WaitForUpdateInterrupt did not exit immediately after EndUpdateDrain")
		}
		if f.daemon.IsDraining() {
			t.Fatal("stale WaitForUpdateInterrupt re-enabled draining")
		}
	})

	t.Run("delayed receipt from pre-interrupt prepare after rollback triggers zero stale warmups", func(t *testing.T) {
		var warmupCalls atomic.Int32
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 512, nil
			}
		})
		f.daemon.touchParkedResident = func(string, string) bool { return true }

		delayed := &delayedReceiptStream{
			fakeStream:     f.stream,
			pausePrepareID: "prep-pre-interrupt-delayed",
			paused:         make(chan struct{}),
			release:        make(chan struct{}),
		}
		t.Cleanup(func() {
			select {
			case <-delayed.release:
			default:
				close(delayed.release)
			}
		})

		cmdPre := piProviderPrepareCmd("prep-pre-interrupt-delayed", "agent-1", "room-delayed-receipt", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), delayed, cmdPre); err != nil {
			t.Fatalf("handleProviderPrepare(pre): %v", err)
		}
		select {
		case <-delayed.paused:
		case <-time.After(2 * time.Second):
			t.Fatal("pre-interrupt prepare did not reach receipt send")
		}

		// Engage update interrupt and roll back while the pre-interrupt prepare
		// is paused right before scheduling Layer-2 warmup.
		if _, ok := f.daemon.BeginUpdateInterrupt(UpdateInstallShutdownReason); !ok {
			t.Fatal("BeginUpdateInterrupt returned false")
		}
		if !f.daemon.EndUpdateDrain() {
			t.Fatal("EndUpdateDrain returned false")
		}

		// Unblock the delayed pre-interrupt receipt and wait for completion.
		close(delayed.release)
		waitForProviderPrepared(t, f.stream, "prep-pre-interrupt-delayed")
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		if got := warmupCalls.Load(); got != 0 {
			t.Fatalf("delayed pre-interrupt receipt triggered %d stale warmups after rollback, want 0", got)
		}

		// A fresh post-rollback compose on the same room still warms cleanly (1/1).
		cmdPost := piProviderPrepareCmd("prep-post-rollback-fresh", "agent-1", "room-delayed-receipt", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdPost); err != nil {
			t.Fatalf("handleProviderPrepare(post): %v", err)
		}
		waitForProviderPrepared(t, f.stream, "prep-post-rollback-fresh")
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		if got := warmupCalls.Load(); got != 1 {
			t.Fatalf("post-rollback fresh compose warmups = %d, want 1", got)
		}
	})

	t.Run("fresh same-room compose after rollback supersedes canceled pre-interrupt prepare and warms cleanly", func(t *testing.T) {
		var warmupCalls atomic.Int32
		staged := &stagedPrepareBackend{
			firstStarted:    make(chan struct{}),
			firstCanceled:   make(chan struct{}),
			releaseFirstEnd: make(chan struct{}),
		}
		t.Cleanup(func() {
			select {
			case <-staged.releaseFirstEnd:
			default:
				close(staged.releaseFirstEnd)
			}
		})
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.Executor.NewBackend = func(string, native.Profile) (native.Runtime, error) {
				return staged, nil
			}
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 512, nil
			}
		})
		f.daemon.touchParkedResident = func(string, string) bool { return false }

		cmdPre := piProviderPrepareCmd("prep-same-room-pre", "agent-1", "room-same-compose", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdPre); err != nil {
			t.Fatalf("handleProviderPrepare(pre): %v", err)
		}
		select {
		case <-staged.firstStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("pre-interrupt cold prepare did not start")
		}

		if _, ok := f.daemon.BeginUpdateInterrupt(UpdateInstallShutdownReason); !ok {
			t.Fatal("BeginUpdateInterrupt returned false")
		}
		select {
		case <-staged.firstCanceled:
		case <-time.After(2 * time.Second):
			t.Fatal("pre-interrupt cold prepare was not canceled by BeginUpdateInterrupt")
		}
		if !f.daemon.EndUpdateDrain() {
			t.Fatal("EndUpdateDrain returned false")
		}

		// Immediately submit a fresh same-room compose while the canceled
		// pre-interrupt prepare still occupies providerPrepares[key].
		cmdPost := piProviderPrepareCmd("prep-same-room-post", "agent-1", "room-same-compose", true)
		if err := f.daemon.handleProviderPrepare(t.Context(), f.stream, cmdPost); err != nil {
			t.Fatalf("handleProviderPrepare(post): %v", err)
		}

		// Must NOT coalesce into a synchronous already_ready receipt.
		f.stream.mu.Lock()
		for _, ev := range f.stream.events {
			if ev.Type != protocol.EventProviderPrepared {
				continue
			}
			var payload map[string]any
			if json.Unmarshal(ev.Payload, &payload) == nil && payload["prepare_id"] == "prep-same-room-post" {
				f.stream.mu.Unlock()
				t.Fatalf("fresh same-room compose coalesced with canceled pre-interrupt prepare: %+v", payload)
			}
		}
		f.stream.mu.Unlock()

		// Release the canceled predecessor so the superseding prepare runs.
		close(staged.releaseFirstEnd)

		preReceipt := waitForProviderPrepared(t, f.stream, "prep-same-room-pre")
		if preReceipt["outcome"] != "canceled" {
			t.Fatalf("pre-interrupt receipt outcome = %v, want canceled", preReceipt["outcome"])
		}
		postReceipt := waitForProviderPrepared(t, f.stream, "prep-same-room-post")
		if postReceipt["outcome"] != "ready" {
			t.Fatalf("post-rollback fresh compose outcome = %v, want ready", postReceipt["outcome"])
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		if got := staged.calls.Load(); got != 2 {
			t.Fatalf("backend prepare calls = %d, want 2", got)
		}
		if got := warmupCalls.Load(); got != 1 {
			t.Fatalf("post-rollback same-room warmups = %d/1, want 1/1", got)
		}
	})

	t.Run("queued same-room compose behind blocked browse receipt before interrupt triggers zero stale warmups after rollback", func(t *testing.T) {
		var warmupCalls atomic.Int32
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 512, nil
			}
		})
		f.daemon.setConnectionWelcome(1, time.Now())
		f.daemon.touchParkedResident = func(string, string) bool { return true }

		delayed := &delayedReceiptStream{
			fakeStream:     f.stream,
			pausePrepareID: "prep-dispatch-browse-pre",
			paused:         make(chan struct{}),
			release:        make(chan struct{}),
		}
		var releaseOnce sync.Once
		closeRelease := func() { releaseOnce.Do(func() { close(delayed.release) }) }

		connCtx, cancelConn := context.WithCancel(t.Context())
		dispatch := newCommandDispatcher(connCtx, delayed, defaultContextDispatchLimit)
		t.Cleanup(func() {
			cancelConn()
			_ = dispatch.shutdown()
		})
		t.Cleanup(closeRelease)

		cmdBrowse := piProviderPrepareCmd("prep-dispatch-browse-pre", "agent-1", "room-dispatch-interrupt", false)
		cmdBrowse.ConnectionEpoch = 1
		if err := f.daemon.handleConnectionCommand(t.Context(), connCtx, delayed, dispatch, cmdBrowse, 0); err != nil {
			t.Fatalf("handleConnectionCommand(browse): %v", err)
		}
		select {
		case <-delayed.paused:
		case <-time.After(2 * time.Second):
			t.Fatal("parked browse receipt did not block on room dispatcher worker")
		}

		// Queue a same-room compose while the room worker is held inside the parked
		// browse receipt: connection.go reserves composeSeq immediately on receive,
		// while recordRoomPresencePrepare runs only after dequeue.
		cmdComposePre := piProviderPrepareCmd("prep-dispatch-compose-pre", "agent-1", "room-dispatch-interrupt", true)
		cmdComposePre.ConnectionEpoch = 1
		if err := f.daemon.handleConnectionCommand(t.Context(), connCtx, delayed, dispatch, cmdComposePre, 0); err != nil {
			t.Fatalf("handleConnectionCommand(pre-compose): %v", err)
		}

		// Interrupt (suspend) and then roll back while the pre-interrupt compose
		// remains queued behind the blocked browse receipt.
		intCtx, cancelInt := context.WithTimeout(t.Context(), 2*time.Second)
		defer cancelInt()
		f.daemon.InterruptForUpdate(intCtx, UpdateInstallShutdownReason)
		if !f.daemon.EndUpdateDrain() {
			t.Fatal("EndUpdateDrain returned false")
		}

		// Unblock the browse receipt so the pre-interrupt compose dequeues after rollback.
		closeRelease()
		browseReceipt := waitForProviderPrepared(t, f.stream, "prep-dispatch-browse-pre")
		if browseReceipt["outcome"] != "already_ready" {
			t.Fatalf("browse receipt outcome = %v, want already_ready", browseReceipt["outcome"])
		}
		preComposeReceipt := waitForProviderPrepared(t, f.stream, "prep-dispatch-compose-pre")
		if preComposeReceipt["outcome"] != "already_ready" {
			t.Fatalf("pre-interrupt compose receipt outcome = %v, want already_ready", preComposeReceipt["outcome"])
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		if got := warmupCalls.Load(); got != 0 {
			t.Fatalf("queued pre-interrupt compose triggered %d stale warmups after rollback, want 0", got)
		}

		// A fresh post-rollback compose on the same room must warm cleanly (1/1).
		cmdComposePost := piProviderPrepareCmd("prep-dispatch-compose-post", "agent-1", "room-dispatch-interrupt", true)
		cmdComposePost.ConnectionEpoch = 1
		if err := f.daemon.handleConnectionCommand(t.Context(), connCtx, delayed, dispatch, cmdComposePost, 0); err != nil {
			t.Fatalf("handleConnectionCommand(post-compose): %v", err)
		}
		postComposeReceipt := waitForProviderPrepared(t, f.stream, "prep-dispatch-compose-post")
		if postComposeReceipt["outcome"] != "already_ready" {
			t.Fatalf("post-rollback compose receipt outcome = %v, want already_ready", postComposeReceipt["outcome"])
		}
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		if got := warmupCalls.Load(); got != 1 {
			t.Fatalf("post-rollback fresh compose warmups = %d, want 1", got)
		}
	})

	t.Run("queued same-room compose arriving during update interrupt triggers zero stale warmups after rollback", func(t *testing.T) {
		var warmupCalls atomic.Int32
		f := newPiRoomWarmupFixture(t, func(opts *Options) {
			opts.WarmupRoomPrefix = func(context.Context, RoomPrefixWarmupRequest) (int, error) {
				warmupCalls.Add(1)
				return 512, nil
			}
		})
		f.daemon.setConnectionWelcome(1, time.Now())
		f.daemon.touchParkedResident = func(string, string) bool { return true }

		delayed := &delayedReceiptStream{
			fakeStream:     f.stream,
			pausePrepareID: "prep-dispatch-browse-during",
			paused:         make(chan struct{}),
			release:        make(chan struct{}),
		}
		var releaseOnce sync.Once
		closeRelease := func() { releaseOnce.Do(func() { close(delayed.release) }) }

		connCtx, cancelConn := context.WithCancel(t.Context())
		dispatch := newCommandDispatcher(connCtx, delayed, defaultContextDispatchLimit)
		t.Cleanup(func() {
			cancelConn()
			_ = dispatch.shutdown()
		})
		t.Cleanup(closeRelease)

		cmdBrowse := piProviderPrepareCmd("prep-dispatch-browse-during", "agent-1", "room-dispatch-during", false)
		cmdBrowse.ConnectionEpoch = 1
		if err := f.daemon.handleConnectionCommand(t.Context(), connCtx, delayed, dispatch, cmdBrowse, 0); err != nil {
			t.Fatalf("handleConnectionCommand(browse): %v", err)
		}
		select {
		case <-delayed.paused:
		case <-time.After(2 * time.Second):
			t.Fatal("parked browse receipt did not block on room dispatcher worker")
		}

		// Engage update interrupt first, then receive a compose while suspended
		// behind the blocked browse receipt, then roll back.
		intCtx, cancelInt := context.WithTimeout(t.Context(), 2*time.Second)
		defer cancelInt()
		f.daemon.InterruptForUpdate(intCtx, UpdateInstallShutdownReason)

		cmdComposeDuring := piProviderPrepareCmd("prep-dispatch-compose-during", "agent-1", "room-dispatch-during", true)
		cmdComposeDuring.ConnectionEpoch = 1
		if err := f.daemon.handleConnectionCommand(t.Context(), connCtx, delayed, dispatch, cmdComposeDuring, 0); err != nil {
			t.Fatalf("handleConnectionCommand(during-compose): %v", err)
		}

		if !f.daemon.EndUpdateDrain() {
			t.Fatal("EndUpdateDrain returned false")
		}

		closeRelease()
		waitForProviderPrepared(t, f.stream, "prep-dispatch-browse-during")
		waitForProviderPrepared(t, f.stream, "prep-dispatch-compose-during")
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		if got := warmupCalls.Load(); got != 0 {
			t.Fatalf("queued during-interrupt compose triggered %d stale warmups after rollback, want 0", got)
		}

		cmdComposePost := piProviderPrepareCmd("prep-dispatch-compose-during-post", "agent-1", "room-dispatch-during", true)
		cmdComposePost.ConnectionEpoch = 1
		if err := f.daemon.handleConnectionCommand(t.Context(), connCtx, delayed, dispatch, cmdComposePost, 0); err != nil {
			t.Fatalf("handleConnectionCommand(post-compose): %v", err)
		}
		waitForProviderPrepared(t, f.stream, "prep-dispatch-compose-during-post")
		f.daemon.preparationWG.Wait()
		f.daemon.roomWarmupWG.Wait()

		if got := warmupCalls.Load(); got != 1 {
			t.Fatalf("post-rollback fresh compose warmups = %d, want 1", got)
		}
	})
}
