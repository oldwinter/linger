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
)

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
}
