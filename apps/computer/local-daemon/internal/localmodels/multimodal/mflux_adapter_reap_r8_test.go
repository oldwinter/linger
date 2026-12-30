//go:build !windows

package multimodal

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func TestMultimodalR8_FindingA_FirstPidfdRecheckFailureRetainsWriterAndLease(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name       string
		openErr    error
		openFD     int
		wantClosed int32
	}{
		{
			name:       "OpenEPERM_FDInfoMissingAtFirstRecheck",
			openErr:    syscall.EPERM,
			openFD:     -1,
			wantClosed: 0,
		},
		{
			name:       "OpenSuccess_FDInfoMissingAtFirstRecheck",
			openErr:    nil,
			openFD:     77,
			wantClosed: 1,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			arbiter := NewMemoryArbiter(ArbiterConfig{
				HostTotalMemoryBytes: 24 * giB,
				PinnedBytes:          giBFloat(1.3),
			})
			t.Cleanup(arbiter.Close)

			// 1. MFluxAdapter.Generate with production signalPidfdVerifiedWith decision logic.
			mfluxWrapper := writeHardeningHelperWrapper(t, dir, "mock-mflux-r8a")
			mfluxProc, mfluxLeaseID, mfluxSurvDir, mfluxFDInfo := setupR7SyntheticPipeSurvivor(t, 941301, 1, 150, "01")
			t.Cleanup(func() { _ = os.RemoveAll(mfluxSurvDir) })

			mfluxAdapter, err := NewMFluxAdapter(MFluxConfig{
				BinaryPath:     mfluxWrapper,
				Env:            withFakeGoRaceSlice([]string{"LINGER_TEST_HARDENING_HELPER=1"}),
				RequestTimeout: 5 * time.Second,
				Arbiter:        arbiter,
			})
			if err != nil {
				t.Fatalf("NewMFluxAdapter: %v", err)
			}
			t.Cleanup(func() {
				_ = os.RemoveAll(mfluxSurvDir)
				_ = mfluxAdapter.Close(context.Background())
			})

			var mfluxSendCalls atomic.Int32
			var mfluxCloseCalls atomic.Int32
			mfluxAdapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) {
				tr.procRoot = mfluxProc
				tr.rootStartTime = 100
				tr.leasePipeID = mfluxLeaseID
				tr.unconfirmedHold = 500 * time.Millisecond
				tr.signalKillFn = func(pid int, _ uint64, verify func() bool) verifiedSignalOutcome {
					return signalPidfdVerifiedWith(
						pid,
						syscall.SIGKILL,
						verify,
						func(_ int) (int, error) {
							_ = os.Remove(mfluxFDInfo)
							return tc.openFD, tc.openErr
						},
						func(_ int, _ syscall.Signal) error {
							mfluxSendCalls.Add(1)
							return nil
						},
						func(fd int) error {
							if fd == tc.openFD {
								mfluxCloseCalls.Add(1)
							}
							return nil
						},
					)
				}
			}

			mfluxRes, mfluxErr := mfluxAdapter.Generate(context.Background(), ImageGenerateRequest{
				Model:  PresetFlux2Klein4BID,
				Prompt: "r8 finding A mflux",
			})
			if mfluxErr == nil || !errors.Is(mfluxErr, ErrMFluxSidecarFailed) || len(mfluxRes.ImageBytes) != 0 {
				t.Fatalf("MFlux Generate (%s) = (%d bytes, %v), want (0 bytes, ErrMFluxSidecarFailed)",
					tc.name, len(mfluxRes.ImageBytes), mfluxErr)
			}
			if got := mfluxSendCalls.Load(); got != 0 {
				t.Fatalf("MFlux (%s) sent %d signals on failed recheck, want 0", tc.name, got)
			}
			if got := mfluxCloseCalls.Load(); got != tc.wantClosed {
				t.Fatalf("MFlux (%s) closed pidfd %d times, want %d", tc.name, got, tc.wantClosed)
			}
			if st := arbiter.Status(); st.ActiveLeases != 1 || st.ActiveModality != string(ModalityImage) {
				t.Fatalf("MFlux (%s) must retain active MemoryArbiter lease: %+v", tc.name, st)
			}

			// Confirmed exit (ENOENT) releases the lease cleanly.
			_ = os.RemoveAll(mfluxSurvDir)
			if closeErr := mfluxAdapter.Close(context.Background()); closeErr != nil {
				t.Fatalf("MFlux Close after confirmed survivor exit: %v", closeErr)
			}
			if st := arbiter.Status(); st.ActiveLeases != 0 {
				t.Fatalf("expected 0 active leases after MFlux survivor exit, got %+v", st)
			}

			// 2. WanVideoAdapter.Generate with production signalPidfdVerifiedWith decision logic.
			wanWrapper := writeHardeningHelperWrapper(t, dir, "mock-wan-r8a")
			wanProc, wanLeaseID, wanSurvDir, wanFDInfo := setupR7SyntheticPipeSurvivor(t, 941302, 1, 150, "01")
			t.Cleanup(func() { _ = os.RemoveAll(wanSurvDir) })

			wanAdapter, err := NewWanVideoAdapter(WanVideoConfig{
				BinaryPath: wanWrapper,
				ModelDir:   filepath.Join(dir, "Wan2.1-T2V-1.3B-MLX"),
				Env: withFakeGoRaceSlice([]string{
					"LINGER_TEST_HARDENING_HELPER=1",
					"LINGER_TEST_HARDENING_KIND=wan",
				}),
				RequestTimeout: 5 * time.Second,
				Arbiter:        arbiter,
			})
			if err != nil {
				t.Fatalf("NewWanVideoAdapter: %v", err)
			}
			t.Cleanup(func() {
				_ = os.RemoveAll(wanSurvDir)
				_ = wanAdapter.Close(context.Background())
			})

			var wanSendCalls atomic.Int32
			var wanCloseCalls atomic.Int32
			wanAdapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) {
				tr.procRoot = wanProc
				tr.rootStartTime = 100
				tr.leasePipeID = wanLeaseID
				tr.unconfirmedHold = 500 * time.Millisecond
				tr.signalKillFn = func(pid int, _ uint64, verify func() bool) verifiedSignalOutcome {
					return signalPidfdVerifiedWith(
						pid,
						syscall.SIGKILL,
						verify,
						func(_ int) (int, error) {
							_ = os.Remove(wanFDInfo)
							return tc.openFD, tc.openErr
						},
						func(_ int, _ syscall.Signal) error {
							wanSendCalls.Add(1)
							return nil
						},
						func(fd int) error {
							if fd == tc.openFD {
								wanCloseCalls.Add(1)
							}
							return nil
						},
					)
				}
			}

			wanRes, wanErr := wanAdapter.Generate(context.Background(), VideoGenerateRequest{
				Model:  PresetWan21T2V13BID,
				Prompt: "r8 finding A wan",
			})
			if wanErr == nil || !errors.Is(wanErr, ErrWanWorkerFailed) || len(wanRes.VideoBytes) != 0 {
				t.Fatalf("Wan Generate (%s) = (%d bytes, %v), want (0 bytes, ErrWanWorkerFailed)",
					tc.name, len(wanRes.VideoBytes), wanErr)
			}
			if got := wanSendCalls.Load(); got != 0 {
				t.Fatalf("Wan (%s) sent %d signals on failed recheck, want 0", tc.name, got)
			}
			if got := wanCloseCalls.Load(); got != tc.wantClosed {
				t.Fatalf("Wan (%s) closed pidfd %d times, want %d", tc.name, got, tc.wantClosed)
			}
			if st := arbiter.Status(); st.ActiveLeases != 1 || !st.ExclusiveActive {
				t.Fatalf("Wan (%s) must retain ExclusiveLease: %+v", tc.name, st)
			}

			_ = os.RemoveAll(wanSurvDir)
			if closeErr := wanAdapter.Close(context.Background()); closeErr != nil {
				t.Fatalf("Wan Close after confirmed survivor exit: %v", closeErr)
			}
			if st := arbiter.Status(); st.ActiveLeases != 0 || st.ExclusiveActive {
				t.Fatalf("expected 0 active leases after Wan survivor exit, got %+v", st)
			}
		})
	}
}

func newR8SignalBarrier(t *testing.T) (barrier, sigEntered chan struct{}, closeBarrier func(), attach func(*managedCommandTracker)) {
	t.Helper()
	barrier = make(chan struct{})
	sigEntered = make(chan struct{})
	var closeOnce, sigOnce sync.Once
	closeBarrier = func() { closeOnce.Do(func() { close(barrier) }) }
	t.Cleanup(closeBarrier)
	attach = func(tr *managedCommandTracker) {
		tr.rawGroupSignalFn = func(int, syscall.Signal) error { return nil }
		tr.signalCmdFn = func(c *exec.Cmd, sig syscall.Signal) error {
			sigOnce.Do(func() { close(sigEntered) })
			<-barrier
			return process.Signal(c, sig)
		}
	}
	return barrier, sigEntered, closeBarrier, attach
}

func TestMultimodalR8_FindingB_ActiveCloseAndRequestCancelBoundedAgainstBarriers(t *testing.T) {
	t.Run("ShortDeadlineClose_MFluxAndWan_ReturnPromptlyWhileRetainingLease", func(t *testing.T) {
		dir := t.TempDir()
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(arbiter.Close)

		holdFile := filepath.Join(dir, "hold-short-close")
		if err := os.WriteFile(holdFile, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(holdFile) })

		// 1. MFluxAdapter Close(30ms) with deterministic record-only raw group + signalCmd barrier.
		mfluxWrapper := writeHardeningHelperWrapper(t, dir, "mock-mflux-r8b1")
		mfluxReady := filepath.Join(dir, "mflux-ready.pid")
		_, mfluxSigEntered, closeMFluxBarrier, attachMFlux := newR8SignalBarrier(t)
		mfluxAdapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath: mfluxWrapper,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_HARDENING_HELPER=1",
				"LINGER_TEST_HARDENING_MODE=hang_after_setsid",
				"LINGER_TEST_READY_FILE=" + mfluxReady,
				"LINGER_TEST_HOLD_FILE=" + holdFile,
			}),
			RequestTimeout: 5 * time.Second,
			Arbiter:        arbiter,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		mfluxAdapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) { attachMFlux(tr) }

		mfluxDone := make(chan error, 1)
		go func() {
			_, gErr := mfluxAdapter.Generate(context.Background(), ImageGenerateRequest{
				Model:  PresetFlux2Klein4BID,
				Prompt: "r8 finding B mflux short close",
			})
			mfluxDone <- gErr
		}()
		_ = waitForHardeningPIDFile(t, mfluxReady, 3*time.Second)
		waitForCondition(t, "MFluxAdapter.Running() == true", time.Second, mfluxAdapter.Running)

		shortCtx, shortCancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
		defer shortCancel()
		start := time.Now()
		closeErr := mfluxAdapter.Close(shortCtx)
		elapsed := time.Since(start)
		if !errors.Is(closeErr, context.DeadlineExceeded) {
			t.Fatalf("MFlux Close(30ms) err = %v, want context.DeadlineExceeded", closeErr)
		}
		if elapsed >= 100*time.Millisecond {
			t.Fatalf("MFlux Close(30ms) blocked on signal barrier for %v, want < 100ms", elapsed)
		}
		<-mfluxSigEntered
		if st := arbiter.Status(); st.ActiveLeases != 1 {
			t.Fatalf("MFlux must retain active lease while barrier is stalled, got %+v", st)
		}
		closeMFluxBarrier()
		if finalErr := mfluxAdapter.Close(context.Background()); finalErr != nil {
			t.Fatalf("MFlux final Close after barrier unblocked: %v", finalErr)
		}
		if gErr := <-mfluxDone; gErr == nil {
			t.Fatal("expected canceled MFlux Generate to return non-nil error")
		}
		if st := arbiter.Status(); st.ActiveLeases != 0 {
			t.Fatalf("expected 0 active leases after MFlux final Close, got %+v", st)
		}

		// 2. WanVideoAdapter Close(30ms) with deterministic record-only raw group + signalCmd barrier.
		wanWrapper := writeHardeningHelperWrapper(t, dir, "mock-wan-r8b1")
		wanReady := filepath.Join(dir, "wan-ready.pid")
		_, wanSigEntered, closeWanBarrier, attachWan := newR8SignalBarrier(t)
		wanAdapter, err := NewWanVideoAdapter(WanVideoConfig{
			BinaryPath: wanWrapper,
			ModelDir:   filepath.Join(dir, "Wan2.1-T2V-1.3B-MLX"),
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_HARDENING_HELPER=1",
				"LINGER_TEST_HARDENING_KIND=wan",
				"LINGER_TEST_HARDENING_MODE=hang_after_setsid",
				"LINGER_TEST_READY_FILE=" + wanReady,
				"LINGER_TEST_HOLD_FILE=" + holdFile,
			}),
			RequestTimeout: 5 * time.Second,
			Arbiter:        arbiter,
		})
		if err != nil {
			t.Fatalf("NewWanVideoAdapter: %v", err)
		}
		wanAdapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) { attachWan(tr) }

		wanDone := make(chan error, 1)
		go func() {
			_, gErr := wanAdapter.Generate(context.Background(), VideoGenerateRequest{
				Model:  PresetWan21T2V13BID,
				Prompt: "r8 finding B wan short close",
			})
			wanDone <- gErr
		}()
		_ = waitForHardeningPIDFile(t, wanReady, 3*time.Second)
		waitForCondition(t, "WanVideoAdapter.Running() == true", time.Second, wanAdapter.Running)

		wanShortCtx, wanShortCancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
		defer wanShortCancel()
		wanStart := time.Now()
		wanCloseErr := wanAdapter.Close(wanShortCtx)
		wanElapsed := time.Since(wanStart)
		if !errors.Is(wanCloseErr, context.DeadlineExceeded) {
			t.Fatalf("Wan Close(30ms) err = %v, want context.DeadlineExceeded", wanCloseErr)
		}
		if wanElapsed >= 100*time.Millisecond {
			t.Fatalf("Wan Close(30ms) blocked on signal barrier for %v, want < 100ms", wanElapsed)
		}
		<-wanSigEntered
		if st := arbiter.Status(); st.ActiveLeases != 1 || !st.ExclusiveActive {
			t.Fatalf("Wan must retain ExclusiveLease while barrier is stalled, got %+v", st)
		}
		closeWanBarrier()
		if finalErr := wanAdapter.Close(context.Background()); finalErr != nil {
			t.Fatalf("Wan final Close after barrier unblocked: %v", finalErr)
		}
		if gErr := <-wanDone; gErr == nil {
			t.Fatal("expected canceled Wan Generate to return non-nil error")
		}
		if st := arbiter.Status(); st.ActiveLeases != 0 || st.ExclusiveActive {
			t.Fatalf("expected 0 active leases after Wan final Close, got %+v", st)
		}
	})

	t.Run("AlreadyCanceledClose_MFluxAndWan_ReturnImmediately", func(t *testing.T) {
		dir := t.TempDir()
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(arbiter.Close)

		holdFile := filepath.Join(dir, "hold-canceled-close")
		if err := os.WriteFile(holdFile, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(holdFile) })

		canceledCtx, cancelNow := context.WithCancel(context.Background())
		cancelNow()

		// MFluxAdapter Close(canceledCtx)
		mfluxWrapper := writeHardeningHelperWrapper(t, dir, "mock-mflux-r8b2")
		mfluxReady := filepath.Join(dir, "mflux-ready-c.pid")
		_, mfluxSigEntered, closeMFluxBarrier, attachMFlux := newR8SignalBarrier(t)
		mfluxAdapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath: mfluxWrapper,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_HARDENING_HELPER=1",
				"LINGER_TEST_HARDENING_MODE=hang_after_setsid",
				"LINGER_TEST_READY_FILE=" + mfluxReady,
				"LINGER_TEST_HOLD_FILE=" + holdFile,
			}),
			RequestTimeout: 5 * time.Second,
			Arbiter:        arbiter,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		mfluxAdapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) { attachMFlux(tr) }

		mfluxDone := make(chan struct{})
		go func() {
			defer close(mfluxDone)
			_, _ = mfluxAdapter.Generate(context.Background(), ImageGenerateRequest{
				Model:  PresetFlux2Klein4BID,
				Prompt: "r8 finding B mflux canceled close",
			})
		}()
		_ = waitForHardeningPIDFile(t, mfluxReady, 3*time.Second)
		waitForCondition(t, "MFluxAdapter.Running() == true", time.Second, mfluxAdapter.Running)

		start := time.Now()
		cErr := mfluxAdapter.Close(canceledCtx)
		elapsed := time.Since(start)
		if !errors.Is(cErr, context.Canceled) || elapsed >= 60*time.Millisecond {
			t.Fatalf("MFlux Close(canceledCtx) = (%v, %v), want (context.Canceled, <60ms)", cErr, elapsed)
		}
		<-mfluxSigEntered
		if st := arbiter.Status(); st.ActiveLeases != 1 {
			t.Fatalf("MFlux must retain lease during stalled signal barrier, got %+v", st)
		}
		closeMFluxBarrier()
		if err := mfluxAdapter.Close(context.Background()); err != nil {
			t.Fatalf("MFlux final Close: %v", err)
		}
		<-mfluxDone

		// WanVideoAdapter Close(canceledCtx)
		wanWrapper := writeHardeningHelperWrapper(t, dir, "mock-wan-r8b2")
		wanReady := filepath.Join(dir, "wan-ready-c.pid")
		_, wanSigEntered, closeWanBarrier, attachWan := newR8SignalBarrier(t)
		wanAdapter, err := NewWanVideoAdapter(WanVideoConfig{
			BinaryPath: wanWrapper,
			ModelDir:   filepath.Join(dir, "Wan2.1-T2V-1.3B-MLX"),
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_HARDENING_HELPER=1",
				"LINGER_TEST_HARDENING_KIND=wan",
				"LINGER_TEST_HARDENING_MODE=hang_after_setsid",
				"LINGER_TEST_READY_FILE=" + wanReady,
				"LINGER_TEST_HOLD_FILE=" + holdFile,
			}),
			RequestTimeout: 5 * time.Second,
			Arbiter:        arbiter,
		})
		if err != nil {
			t.Fatalf("NewWanVideoAdapter: %v", err)
		}
		wanAdapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) { attachWan(tr) }

		wanDone := make(chan struct{})
		go func() {
			defer close(wanDone)
			_, _ = wanAdapter.Generate(context.Background(), VideoGenerateRequest{
				Model:  PresetWan21T2V13BID,
				Prompt: "r8 finding B wan canceled close",
			})
		}()
		_ = waitForHardeningPIDFile(t, wanReady, 3*time.Second)
		waitForCondition(t, "WanVideoAdapter.Running() == true", time.Second, wanAdapter.Running)

		wanStart := time.Now()
		wanCErr := wanAdapter.Close(canceledCtx)
		wanElapsed := time.Since(wanStart)
		if !errors.Is(wanCErr, context.Canceled) || wanElapsed >= 60*time.Millisecond {
			t.Fatalf("Wan Close(canceledCtx) = (%v, %v), want (context.Canceled, <60ms)", wanCErr, wanElapsed)
		}
		<-wanSigEntered
		if st := arbiter.Status(); st.ActiveLeases != 1 || !st.ExclusiveActive {
			t.Fatalf("Wan must retain ExclusiveLease during stalled signal barrier, got %+v", st)
		}
		closeWanBarrier()
		if err := wanAdapter.Close(context.Background()); err != nil {
			t.Fatalf("Wan final Close: %v", err)
		}
		<-wanDone
	})

	t.Run("RequestCancellationBoundedWhenSignalAndWaitBarriersStall", func(t *testing.T) {
		dir := t.TempDir()
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(arbiter.Close)

		holdFile := filepath.Join(dir, "hold-req-cancel")
		if err := os.WriteFile(holdFile, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(holdFile) })

		wrapper := writeHardeningHelperWrapper(t, dir, "mock-mflux-r8b3")
		readyFile := filepath.Join(dir, "mflux-reqcancel.pid")
		barrier, sigEntered, closeBarrier, attach := newR8SignalBarrier(t)
		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:          wrapper,
			GracefulStopTimeout: 20 * time.Millisecond,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_HARDENING_HELPER=1",
				"LINGER_TEST_HARDENING_MODE=hang_after_setsid",
				"LINGER_TEST_READY_FILE=" + readyFile,
				"LINGER_TEST_HOLD_FILE=" + holdFile,
			}),
			RequestTimeout: 5 * time.Second,
			Arbiter:        arbiter,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		adapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) {
			tr.reapBudget = 20 * time.Millisecond
			tr.hasReapBudget = true
			tr.unconfirmedHold = 2 * time.Second
			attach(tr)
			tr.processWaitFn = func(c *exec.Cmd) error {
				wErr := process.Wait(c)
				<-barrier
				return wErr
			}
		}

		reqCtx, reqCancel := context.WithCancel(context.Background())
		genErrCh := make(chan error, 1)
		go func() {
			_, gErr := adapter.Generate(reqCtx, ImageGenerateRequest{
				Model:  PresetFlux2Klein4BID,
				Prompt: "r8 finding B request cancel bounded",
			})
			genErrCh <- gErr
		}()
		_ = waitForHardeningPIDFile(t, readyFile, 3*time.Second)
		waitForCondition(t, "MFluxAdapter.Running() == true", time.Second, adapter.Running)

		cancelStart := time.Now()
		reqCancel()

		gErr := <-genErrCh
		cancelElapsed := time.Since(cancelStart)
		if gErr == nil || !errors.Is(gErr, context.Canceled) {
			t.Fatalf("expected canceled Generate error wrapping context.Canceled, got %v", gErr)
		}
		// stopWaitBudget = 20ms + 2*20ms = 60ms; Generate must return well before quarantine hold!
		if cancelElapsed >= 190*time.Millisecond {
			t.Fatalf("request cancellation blocked on barrier (%v), want bounded detach < 190ms", cancelElapsed)
		}
		<-sigEntered
		if st := arbiter.Status(); st.ActiveLeases != 1 {
			t.Fatalf("detached supervisor must retain active lease while wait/signal barrier remains blocked: %+v", st)
		}

		// Once barrier unblocks, single waiter finishes clean and Close() returns nil!
		closeBarrier()
		if closeErr := adapter.Close(context.Background()); closeErr != nil {
			t.Fatalf("expected clean Close once delayed wait/signal barrier completed within quarantine hold, got %v", closeErr)
		}
		if st := arbiter.Status(); st.ActiveLeases != 0 {
			t.Fatalf("expected 0 active leases after barrier unblocked, got %+v", st)
		}
	})
}

func TestMultimodalR8_FindingC_ReleaseOnlyPendingCompletesCleanWithoutQuarantine(t *testing.T) {
	t.Parallel()

	t.Run("RealReleaseCompletesBeforeHandoff_ZeroQuarantineAndNilClose", func(t *testing.T) {
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(arbiter.Close)

		lease, err := arbiter.Acquire(context.Background(), LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            PresetFlux2Klein4BID,
			EstimatedPeakBytes: 4 * giB,
		})
		if err != nil {
			t.Fatalf("Acquire: %v", err)
		}
		t.Cleanup(lease.Release)

		cmd := exec.Command("/usr/bin/true")
		process.Prepare(cmd)
		if err := process.Start(cmd); err != nil {
			t.Fatalf("process.Start: %v", err)
		}
		if err := process.Wait(cmd); err != nil {
			t.Fatalf("process.Wait: %v", err)
		}

		releaseGate := make(chan struct{})
		releaseDone := make(chan struct{})
		res, sup := reapManagedCommandTreeSupervisedWith(cmd, managedReapHooks{
			budget:          25 * time.Millisecond,
			hasBudget:       true,
			unconfirmedHold: 5 * time.Second,
			reapPlatform: func(_ *exec.Cmd, _ time.Time, _ func() time.Time) procPipeReapReport {
				return procPipeReapReport{status: managedReapClean}
			},
			reapLineage: func(_ *exec.Cmd, _ time.Duration) process.ReapReport {
				return process.ReapReport{}
			},
			releaseCmd: func(c *exec.Cmd) {
				<-releaseGate
				process.Release(c)
				close(releaseDone)
			},
		})
		if sup == nil || !sup.releaseOnlyPending || res.status != managedReapTimedOut {
			t.Fatalf("expected releaseOnlyPending supervisor, got (res=%+v, sup=%+v)", res, sup)
		}

		// Finish real process.Release BEFORE handOff (retiring cmd's launch record).
		close(releaseGate)
		<-releaseDone

		var tracker supervisedCleanupTracker
		start := time.Now()
		_, _ = tracker.handOff(lease, ErrMFluxSidecarFailed, sup, nil)

		waitCtx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
		defer cancel()
		if waitErr := tracker.wait(waitCtx); waitErr != nil {
			t.Fatalf("tracker.wait(100ms) returned %v, want nil", waitErr)
		}
		if elapsed := time.Since(start); elapsed >= 80*time.Millisecond {
			t.Fatalf("releaseOnlyPending took %v despite already-completed Release", elapsed)
		}
		if st := arbiter.Status(); st.ActiveLeases != 0 {
			t.Fatalf("expected 0 active leases immediately, got %+v", st)
		}
		if secondWait := tracker.wait(context.Background()); secondWait != nil {
			t.Fatalf("expected nil subsequent Close/tracker error, got %v", secondWait)
		}
	})

	t.Run("RealReleaseCompletes20msAfterHandoff_ExitsHoldEarlyWithNilClose", func(t *testing.T) {
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(arbiter.Close)

		lease, err := arbiter.AcquireExclusive(context.Background(), LeaseRequest{
			Modality:           ModalityVideo,
			ModelID:            PresetWan21T2V13BID,
			EstimatedPeakBytes: 6 * giB,
			RequireExclusive:   true,
		})
		if err != nil {
			t.Fatalf("AcquireExclusive: %v", err)
		}
		t.Cleanup(lease.Release)

		cmd := exec.Command("/usr/bin/true")
		process.Prepare(cmd)
		if err := process.Start(cmd); err != nil {
			t.Fatalf("process.Start: %v", err)
		}
		if err := process.Wait(cmd); err != nil {
			t.Fatalf("process.Wait: %v", err)
		}

		releaseGate := make(chan struct{})
		_, sup := reapManagedCommandTreeSupervisedWith(cmd, managedReapHooks{
			budget:          20 * time.Millisecond,
			hasBudget:       true,
			unconfirmedHold: 5 * time.Second,
			reapPlatform: func(_ *exec.Cmd, _ time.Time, _ func() time.Time) procPipeReapReport {
				return procPipeReapReport{status: managedReapClean}
			},
			reapLineage: func(_ *exec.Cmd, _ time.Duration) process.ReapReport {
				return process.ReapReport{}
			},
			releaseCmd: func(c *exec.Cmd) {
				<-releaseGate
				process.Release(c)
			},
		})
		if sup == nil || !sup.releaseOnlyPending {
			t.Fatalf("expected releaseOnlyPending supervisor, got %+v", sup)
		}

		var tracker supervisedCleanupTracker
		start := time.Now()
		_, _ = tracker.handOff(lease, ErrWanWorkerFailed, sup, nil)
		time.AfterFunc(20*time.Millisecond, func() {
			close(releaseGate)
		})

		waitCtx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		defer cancel()
		if waitErr := tracker.wait(waitCtx); waitErr != nil {
			t.Fatalf("tracker.wait(200ms) returned %v, want nil", waitErr)
		}
		if elapsed := time.Since(start); elapsed >= 150*time.Millisecond {
			t.Fatalf("expected immediate wakeup after 20ms Release completion on 5s hold, took %v", elapsed)
		}
		if st := arbiter.Status(); st.ActiveLeases != 0 || st.ExclusiveActive {
			t.Fatalf("expected ExclusiveLease to release immediately upon delayed Release success: %+v", st)
		}
		if secondWait := tracker.wait(context.Background()); secondWait != nil {
			t.Fatalf("expected nil subsequent Close/tracker error, got %v", secondWait)
		}
	})

	t.Run("ReleaseOnlyPending_PanicAndPermanentStallStillFailClosed", func(t *testing.T) {
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(arbiter.Close)

		// 1. Late panic on releaseOnlyPending wakes immediately and records error.
		leasePanic, err := arbiter.Acquire(context.Background(), LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            PresetFlux2Klein4BID,
			EstimatedPeakBytes: 4 * giB,
		})
		if err != nil {
			t.Fatalf("Acquire: %v", err)
		}
		t.Cleanup(leasePanic.Release)

		panicGate := make(chan struct{})
		_, supPanic := reapManagedCommandTreeSupervisedWith(exec.Command("true"), managedReapHooks{
			budget:          15 * time.Millisecond,
			hasBudget:       true,
			unconfirmedHold: 5 * time.Second,
			reapPlatform: func(_ *exec.Cmd, _ time.Time, _ func() time.Time) procPipeReapReport {
				return procPipeReapReport{status: managedReapClean}
			},
			waitEmpty:   func(_ *exec.Cmd, _ time.Duration) bool { return true },
			reapLineage: func(_ *exec.Cmd, _ time.Duration) process.ReapReport { return process.ReapReport{} },
			releaseCmd: func(_ *exec.Cmd) {
				<-panicGate
				panic("late release panic")
			},
		})
		var panicTracker supervisedCleanupTracker
		_, _ = panicTracker.handOff(leasePanic, ErrMFluxSidecarFailed, supPanic, nil)
		time.AfterFunc(15*time.Millisecond, func() { close(panicGate) })

		waitCtx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		defer cancel()
		pErr := panicTracker.wait(waitCtx)
		if pErr == nil || !errors.Is(pErr, ErrMFluxSidecarFailed) {
			t.Fatalf("expected unresolved error on panicking releaseOnlyPending, got %v", pErr)
		}
		if arbiter.Status().ActiveLeases != 0 {
			t.Fatalf("expected 0 active leases after release panic, got %+v", arbiter.Status())
		}

		// 2. Permanent stall on releaseOnlyPending holds for holdBudget then fails closed.
		leaseStall, err := arbiter.Acquire(context.Background(), LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            PresetFlux2Klein4BID,
			EstimatedPeakBytes: 4 * giB,
		})
		if err != nil {
			t.Fatalf("Acquire: %v", err)
		}
		t.Cleanup(leaseStall.Release)

		stallGate := make(chan struct{})
		defer close(stallGate)
		_, supStall := reapManagedCommandTreeSupervisedWith(exec.Command("true"), managedReapHooks{
			budget:          15 * time.Millisecond,
			hasBudget:       true,
			unconfirmedHold: 45 * time.Millisecond,
			reapPlatform: func(_ *exec.Cmd, _ time.Time, _ func() time.Time) procPipeReapReport {
				return procPipeReapReport{status: managedReapClean}
			},
			waitEmpty:   func(_ *exec.Cmd, _ time.Duration) bool { return true },
			reapLineage: func(_ *exec.Cmd, _ time.Duration) process.ReapReport { return process.ReapReport{} },
			releaseCmd: func(_ *exec.Cmd) {
				<-stallGate
			},
		})
		var stallTracker supervisedCleanupTracker
		_, _ = stallTracker.handOff(leaseStall, ErrMFluxSidecarFailed, supStall, nil)
		stallErr := stallTracker.wait(context.Background())
		if stallErr == nil || !errors.Is(stallErr, ErrMFluxSidecarFailed) {
			t.Fatalf("expected unresolved timeout error on permanently stalled release, got %v", stallErr)
		}
		if arbiter.Status().ActiveLeases != 0 {
			t.Fatalf("expected 0 active leases after permanent release stall hold expiry, got %+v", arbiter.Status())
		}
	})
}

func TestMultimodalR8_FindingD_SharedDeadlineZeroReleaseOverrunAndZeroPostDeadlineProcIO(t *testing.T) {
	t.Parallel()

	t.Run("ExhaustedSharedDeadlineAddsZeroWallWaitOnBlockedRelease", func(t *testing.T) {
		var clockMu sync.Mutex
		cur := time.Unix(1_700_000_500, 0)
		nowFn := func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return cur
		}
		advance := func(d time.Duration) {
			clockMu.Lock()
			cur = cur.Add(d)
			clockMu.Unlock()
		}

		releaseGate := make(chan struct{})
		cmd := exec.Command("true")
		wallStart := time.Now()
		res, sup := reapManagedCommandTreeSupervisedWith(cmd, managedReapHooks{
			now:             nowFn,
			budget:          100 * time.Millisecond,
			hasBudget:       true,
			unconfirmedHold: 200 * time.Millisecond,
			reapPlatform: func(_ *exec.Cmd, _ time.Time, _ func() time.Time) procPipeReapReport {
				return procPipeReapReport{status: managedReapClean}
			},
			waitEmpty: func(_ *exec.Cmd, _ time.Duration) bool { return true },
			reapLineage: func(_ *exec.Cmd, _ time.Duration) process.ReapReport {
				advance(105 * time.Millisecond)
				return process.ReapReport{}
			},
			releaseCmd: func(_ *exec.Cmd) {
				<-releaseGate
			},
		})
		wallElapsed := time.Since(wallStart)
		if wallElapsed >= 25*time.Millisecond {
			close(releaseGate)
			t.Fatalf("exhausted shared deadline added %v wall time on blocked release, want ~0ms (<25ms)", wallElapsed)
		}
		if res.status != managedReapTimedOut || sup == nil || !sup.releaseOnlyPending {
			close(releaseGate)
			t.Fatalf("expected timed_out + releaseOnlyPending supervisor, got (%+v, %+v)", res, sup)
		}

		// Unblocking release resolves the handed-off supervisor cleanly with nil error.
		close(releaseGate)
		var tracker supervisedCleanupTracker
		_, _ = tracker.handOff(nil, ErrMFluxSidecarFailed, sup, nil)
		if err := tracker.wait(context.Background()); err != nil {
			t.Fatalf("expected nil tracker error once async release finished, got %v", err)
		}
	})

	t.Run("TimeoutReportCopiesPendingTokensWithoutPostDeadlineProcStatReads", func(t *testing.T) {
		procRoot, leaseID, survDir, _ := setupR7SyntheticPipeSurvivor(t, 941501, 1, 150, "01")
		cur := time.Unix(1_700_000_600, 0)
		deadline := cur.Add(40 * time.Millisecond)

		var signaled atomic.Bool
		rep := reapProcPipeWriteHolders(procPipeReapOps{
			procRoot:      procRoot,
			selfPID:       5000,
			ownUID:        uint32(os.Getuid()),
			rootStartTime: 100,
			leasePipe:     leaseID,
			now:           func() time.Time { return cur },
			signalKill: func(_ int, _ uint64, _ func() bool) verifiedSignalOutcome {
				signaled.Store(true)
				// Advance deterministic clock TO deadline and remove stat only at expiry.
				cur = deadline
				_ = os.RemoveAll(survDir)
				return signalOutcomeSent
			},
		}, deadline)
		if !signaled.Load() {
			t.Fatal("expected signalKill to execute before deadline")
		}
		if rep.status != managedReapTimedOut {
			t.Fatalf("expected managedReapTimedOut, got %+v", rep)
		}
		if rep.ops.unconfirmed[941501] != 150 || rep.unconfirmed != 1 || rep.liveHolders != 1 {
			t.Fatalf("post-deadline stat mutation must not be read; want saved (941501->150) count=1, got rep=%+v saved=%v",
				rep, rep.ops.unconfirmed)
		}
	})
}

func TestMultimodalR8_FindingE_PipeReapObserverFiresBeforeLineageReap(t *testing.T) {
	t.Parallel()

	var events []string
	var observedSignaled []int
	cmd := exec.Command("true")
	res, sup := reapManagedCommandTreeSupervisedWith(cmd, managedReapHooks{
		budget:    100 * time.Millisecond,
		hasBudget: true,
		reapPlatform: func(_ *exec.Cmd, _ time.Time, _ func() time.Time) procPipeReapReport {
			events = append(events, "pipe_reap")
			return procPipeReapReport{
				status:       managedReapClean,
				signaledPIDs: []int{9911},
			}
		},
		onPipeReap: func(rep procPipeReapReport) {
			events = append(events, "on_pipe_reap")
			observedSignaled = slices.Clone(rep.signaledPIDs)
		},
		waitEmpty: func(_ *exec.Cmd, _ time.Duration) bool {
			events = append(events, "wait_empty")
			return true
		},
		reapLineage: func(_ *exec.Cmd, _ time.Duration) process.ReapReport {
			events = append(events, "reap_lineage")
			return process.ReapReport{}
		},
		releaseCmd: func(_ *exec.Cmd) {
			events = append(events, "release_cmd")
		},
	})
	if sup != nil || !res.clean() {
		t.Fatalf("expected clean result with nil supervisor, got (%+v, %+v)", res, sup)
	}
	wantEvents := []string{"pipe_reap", "on_pipe_reap", "wait_empty", "reap_lineage", "release_cmd"}
	if !slices.Equal(events, wantEvents) || !slices.Equal(observedSignaled, []int{9911}) {
		t.Fatalf("observer ordering mismatch: events=%v (want %v) signaled=%v", events, wantEvents, observedSignaled)
	}
}

func TestMultimodalR8_FindingF_ConsistentTerminalStateAcrossPendingAndUnconfirmed(t *testing.T) {
	t.Parallel()

	procRoot, leaseID, survDir, _ := setupR7SyntheticPipeSurvivor(t, 941601, 1, 150, "01")
	t.Cleanup(func() { _ = os.RemoveAll(survDir) })

	// 1. Seed unconfirmed token (941601 -> 150) via initial denial.
	rep1 := reapProcPipeWriteHolders(procPipeReapOps{
		procRoot:      procRoot,
		selfPID:       5000,
		ownUID:        uint32(os.Getuid()),
		rootStartTime: 100,
		leasePipe:     leaseID,
		signalKill: func(_ int, _ uint64, _ func() bool) verifiedSignalOutcome {
			return signalOutcomeUnconfirmed
		},
	}, time.Now().Add(80*time.Millisecond))
	if rep1.status != managedReapUnknown || rep1.ops.unconfirmed[941601] != 150 {
		t.Fatalf("expected initial unconfirmed token (941601->150), got %+v", rep1)
	}

	// 2. Retry reports signalOutcomeSent while fixture transitions to persistent Z
	// with the same start tick (150) past 200ms: token MUST NOT clear until collected!
	rep2 := reapProcPipeWriteHolders(procPipeReapOps{
		procRoot:      rep1.ops.procRoot,
		selfPID:       rep1.ops.selfPID,
		ownUID:        rep1.ops.ownUID,
		rootStartTime: rep1.ops.rootStartTime,
		leasePipe:     rep1.ops.leasePipe,
		unconfirmed:   rep1.ops.unconfirmed,
		signalKill: func(pid int, startTicks uint64, _ func() bool) verifiedSignalOutcome {
			pDir := filepath.Join(procRoot, strconv.Itoa(pid))
			_ = os.RemoveAll(filepath.Join(pDir, "fd"))
			zStat := fmt.Sprintf("%d (detached) Z 1 %d %d 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 %d 0 0\n",
				pid, pid, pid, startTicks)
			_ = os.WriteFile(filepath.Join(pDir, "stat"), []byte(zStat), 0o600)
			return signalOutcomeSent
		},
	}, time.Now().Add(260*time.Millisecond))
	if rep2.status != managedReapTimedOut || rep2.ops.unconfirmed[941601] != 150 {
		t.Fatalf("uncollected Z stat must remain unresolved with saved (941601->150), got status=%v saved=%v",
			rep2.status, rep2.ops.unconfirmed)
	}

	// 3. Once the zombie is actually collected from /proc (ENOENT), retry reports clean.
	_ = os.RemoveAll(survDir)
	rep3 := reapProcPipeWriteHolders(rep2.ops, time.Now().Add(80*time.Millisecond))
	if rep3.status != managedReapClean || len(rep3.ops.unconfirmed) != 0 {
		t.Fatalf("expected clean reap after zombie collection (ENOENT), got %+v", rep3)
	}
}
