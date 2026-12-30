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
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func writeConditionalHangHelperWrapper(t *testing.T, dir, name, hangGateFile string) string {
	t.Helper()
	selfExe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	p := filepath.Join(dir, name)
	body := fmt.Sprintf(
		"#!/bin/sh\nif [ -f %q ]; then\n  export LINGER_TEST_HARDENING_MODE=hang_after_setsid\nfi\nexec %q -test.run=^TestMFluxWanHardeningHelperProcess$ -- \"$@\"\n",
		hangGateFile,
		selfExe,
	)
	if err := os.WriteFile(p, []byte(body), 0o700); err != nil {
		t.Fatalf("write wrapper %s: %v", p, err)
	}
	return p
}

func waitForCondition(t *testing.T, desc string, timeout time.Duration, fn func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if fn() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out after %v waiting for %s", timeout, desc)
}

func TestMultimodalR9_Finding1_RetryAfterHoldExpiryFailsClosedAndPreservesLiveWorker(t *testing.T) {
	t.Run("MFlux_CloseRetargetsAndRecoveryAfterDetachedWorkerExits", func(t *testing.T) {
		for _, closeWhileAlive := range []bool{true, false} {
			modeName := "RecoverAndGenerateAfterWorker1Exits"
			if closeWhileAlive {
				modeName = "CloseRetargetsStillLiveWorker1"
			}
			t.Run(modeName, func(t *testing.T) {
				dir := t.TempDir()
				arbiter := NewMemoryArbiter(ArbiterConfig{
					HostTotalMemoryBytes: 24 * giB,
					PinnedBytes:          giBFloat(1.3),
				})
				t.Cleanup(arbiter.Close)

				hangGate := filepath.Join(dir, "hang-gate")
				holdFile := filepath.Join(dir, "worker1-hold")
				readyFile := filepath.Join(dir, "worker1-ready.pid")
				if err := os.WriteFile(hangGate, []byte("1"), 0o600); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(holdFile, []byte("1"), 0o600); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() {
					_ = os.Remove(hangGate)
					_ = os.Remove(holdFile)
				})

				wrapper := writeConditionalHangHelperWrapper(t, dir, "mock-mflux-r9f1", hangGate)
				adapter, err := NewMFluxAdapter(MFluxConfig{
					BinaryPath:          wrapper,
					GracefulStopTimeout: 20 * time.Millisecond,
					RequestTimeout:      5 * time.Second,
					Arbiter:             arbiter,
					Env: withFakeGoRaceSlice([]string{
						"LINGER_TEST_HARDENING_HELPER=1",
						"LINGER_TEST_READY_FILE=" + readyFile,
						"LINGER_TEST_HOLD_FILE=" + holdFile,
					}),
				})
				if err != nil {
					t.Fatalf("NewMFluxAdapter: %v", err)
				}
				t.Cleanup(func() {
					_ = os.Remove(holdFile)
					_ = adapter.Close(context.Background())
				})

				var launchSeq atomic.Int32
				var worker1StopAttempts atomic.Int32
				var denySignals atomic.Bool
				denySignals.Store(true)

				adapter.testPrepareTracker = func(cmd *exec.Cmd, tr *managedCommandTracker) {
					seq := launchSeq.Add(1)
					if seq != 1 {
						return
					}
					tr.reapBudget = 30 * time.Millisecond
					tr.hasReapBudget = true
					tr.unconfirmedHold = 85 * time.Millisecond
					tr.rawGroupSignalFn = func(pgid int, sig syscall.Signal) error {
						if denySignals.Load() {
							return syscall.EPERM
						}
						if pgid > 1 {
							_ = syscall.Kill(-pgid, sig)
						}
						return nil
					}
					tr.signalCmdFn = func(c *exec.Cmd, sig syscall.Signal) error {
						worker1StopAttempts.Add(1)
						if denySignals.Load() {
							return syscall.EPERM
						}
						return process.Signal(c, sig)
					}
				}

				reqCtx, reqCancel := context.WithCancel(context.Background())
				gen1ErrCh := make(chan error, 1)
				go func() {
					_, gErr := adapter.Generate(reqCtx, ImageGenerateRequest{
						Model:  PresetFlux2Klein4BID,
						Prompt: "r9 finding 1 mflux worker 1",
					})
					gen1ErrCh <- gErr
				}()

				pid1 := waitForHardeningPIDFile(t, readyFile, 3*time.Second)
				waitForCondition(t, "MFluxAdapter.Running() == true", time.Second, adapter.Running)
				// Remove hangGate so any erroneously spawned second worker would complete immediately.
				_ = os.Remove(hangGate)

				reqCancel()
				if gErr := <-gen1ErrCh; gErr == nil {
					t.Fatal("expected canceled first Generate to return error")
				}

				// Wait for quarantine hold expiry (ActiveLeases == 0) while worker 1 remains alive.
				waitForCondition(t, "MFlux quarantine hold expiry", 2*time.Second, func() bool {
					return arbiter.Status().ActiveLeases == 0
				})
				if !processAlive(pid1) {
					t.Fatalf("expected worker 1 (pid=%d) to remain alive under EPERM after hold expiry", pid1)
				}

				// Retry Generate while detached worker 1 is still alive: MUST fail closed immediately!
				retryRes, retryErr := adapter.Generate(context.Background(), ImageGenerateRequest{
					Model:  PresetZImageTurboID,
					Prompt: "r9 finding 1 mflux overlapping retry",
				})
				if retryErr == nil || !errors.Is(retryErr, ErrMFluxSidecarFailed) || !strings.Contains(retryErr.Error(), "previous generation worker is still exiting") {
					t.Fatalf("retry MFlux Generate while worker 1 alive = (%d bytes, %v), want ErrMFluxSidecarFailed('previous generation worker is still exiting')",
						len(retryRes.ImageBytes), retryErr)
				}
				if got := launchSeq.Load(); got != 1 {
					t.Fatalf("retry MFlux Generate spawned overlapping subprocess (launchSeq=%d, want 1)", got)
				}
				if st := arbiter.Status(); st.ActiveLeases != 0 {
					t.Fatalf("failed retry must not leak or retain MemoryArbiter lease, got %+v", st)
				}
				if !adapter.Running() {
					t.Fatal("MFluxAdapter.Running() became false while worker 1 is still alive")
				}
				if st := adapter.Status(); !st.Running || st.ActiveModel != PresetFlux2Klein4BID {
					t.Fatalf("MFluxAdapter.Status() after failed retry = (Running=%v, ActiveModel=%q), want (true, %q)",
						st.Running, st.ActiveModel, PresetFlux2Klein4BID)
				}

				if closeWhileAlive {
					beforeCloseAttempts := worker1StopAttempts.Load()
					shortCtx, shortCancel := context.WithTimeout(context.Background(), 35*time.Millisecond)
					defer shortCancel()
					closeErr := adapter.Close(shortCtx)
					if !errors.Is(closeErr, context.DeadlineExceeded) {
						t.Fatalf("Close(shortCtx) while worker 1 still EPERM = %v, want context.DeadlineExceeded", closeErr)
					}
					afterCloseAttempts := worker1StopAttempts.Load()
					if afterCloseAttempts <= beforeCloseAttempts {
						t.Fatalf("Close did not issue fresh stop attempt to live worker 1 (attempts %d -> %d)",
							beforeCloseAttempts, afterCloseAttempts)
					}
					if !adapter.Running() {
						t.Fatal("MFluxAdapter.Running() must remain true while worker 1 is still alive")
					}

					denySignals.Store(false)
					_ = os.Remove(holdFile)
					_ = adapter.Close(context.Background())
					waitForCondition(t, "MFluxAdapter.Running() == false after worker 1 exit", 2*time.Second, func() bool {
						return !adapter.Running()
					})
					if st := adapter.Status(); st.Running || st.ActiveModel != "" {
						t.Fatalf("MFluxAdapter.Status() after worker 1 exit = %+v, want idle", st)
					}
					return
				}

				// Remove holdFile so worker 1 exits on its own BEFORE Close; verify Running() clears and next Generate succeeds!
				_ = os.Remove(holdFile)
				waitForCondition(t, "worker 1 exit and MFluxAdapter.Running() == false", 2*time.Second, func() bool {
					return !adapter.Running() && !processAlive(pid1)
				})
				if st := adapter.Status(); st.Running || st.ActiveModel != "" {
					t.Fatalf("MFluxAdapter.Status() after worker 1 exited = (Running=%v, ActiveModel=%q), want (false, \"\")",
						st.Running, st.ActiveModel)
				}

				okRes, okErr := adapter.Generate(context.Background(), ImageGenerateRequest{
					Model:  PresetZImageTurboID,
					Prompt: "r9 finding 1 mflux clean recovery generate",
				})
				if okErr != nil || len(okRes.ImageBytes) != len(tinyPNG) {
					t.Fatalf("subsequent MFlux Generate after worker 1 exited = (%d bytes, %v), want (%d bytes, nil)",
						len(okRes.ImageBytes), okErr, len(tinyPNG))
				}
				if got := launchSeq.Load(); got != 2 {
					t.Fatalf("expected launchSeq == 2 after clean recovery Generate, got %d", got)
				}
				if st := arbiter.Status(); st.ActiveLeases != 0 {
					t.Fatalf("expected 0 active leases after recovery Generate, got %+v", st)
				}
			})
		}
	})

	t.Run("Wan_CloseRetargetsAndRecoveryAfterDetachedWorkerExits", func(t *testing.T) {
		for _, closeWhileAlive := range []bool{true, false} {
			modeName := "RecoverAndGenerateAfterWorker1Exits"
			if closeWhileAlive {
				modeName = "CloseRetargetsStillLiveWorker1"
			}
			t.Run(modeName, func(t *testing.T) {
				dir := t.TempDir()
				arbiter := NewMemoryArbiter(ArbiterConfig{
					HostTotalMemoryBytes: 24 * giB,
					PinnedBytes:          giBFloat(1.3),
				})
				t.Cleanup(arbiter.Close)

				hangGate := filepath.Join(dir, "wan-hang-gate")
				holdFile := filepath.Join(dir, "wan-worker1-hold")
				readyFile := filepath.Join(dir, "wan-worker1-ready.pid")
				if err := os.WriteFile(hangGate, []byte("1"), 0o600); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(holdFile, []byte("1"), 0o600); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() {
					_ = os.Remove(hangGate)
					_ = os.Remove(holdFile)
				})

				wrapper := writeConditionalHangHelperWrapper(t, dir, "mock-wan-r9f1", hangGate)
				adapter, err := NewWanVideoAdapter(WanVideoConfig{
					BinaryPath:          wrapper,
					ModelDir:            filepath.Join(dir, "Wan2.1-T2V-1.3B-MLX"),
					GracefulStopTimeout: 20 * time.Millisecond,
					RequestTimeout:      5 * time.Second,
					Arbiter:             arbiter,
					Env: withFakeGoRaceSlice([]string{
						"LINGER_TEST_HARDENING_HELPER=1",
						"LINGER_TEST_HARDENING_KIND=wan",
						"LINGER_TEST_READY_FILE=" + readyFile,
						"LINGER_TEST_HOLD_FILE=" + holdFile,
					}),
				})
				if err != nil {
					t.Fatalf("NewWanVideoAdapter: %v", err)
				}
				t.Cleanup(func() {
					_ = os.Remove(holdFile)
					_ = adapter.Close(context.Background())
				})

				var launchSeq atomic.Int32
				var worker1StopAttempts atomic.Int32
				var denySignals atomic.Bool
				denySignals.Store(true)

				adapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) {
					seq := launchSeq.Add(1)
					if seq != 1 {
						return
					}
					tr.reapBudget = 30 * time.Millisecond
					tr.hasReapBudget = true
					tr.unconfirmedHold = 85 * time.Millisecond
					tr.rawGroupSignalFn = func(pgid int, sig syscall.Signal) error {
						if denySignals.Load() {
							return syscall.EPERM
						}
						if pgid > 1 {
							_ = syscall.Kill(-pgid, sig)
						}
						return nil
					}
					tr.signalCmdFn = func(c *exec.Cmd, sig syscall.Signal) error {
						worker1StopAttempts.Add(1)
						if denySignals.Load() {
							return syscall.EPERM
						}
						return process.Signal(c, sig)
					}
				}

				reqCtx, reqCancel := context.WithCancel(context.Background())
				gen1ErrCh := make(chan error, 1)
				go func() {
					_, gErr := adapter.Generate(reqCtx, VideoGenerateRequest{
						Model:  PresetWan21T2V13BID,
						Prompt: "r9 finding 1 wan worker 1",
					})
					gen1ErrCh <- gErr
				}()

				pid1 := waitForHardeningPIDFile(t, readyFile, 3*time.Second)
				waitForCondition(t, "WanVideoAdapter.Running() == true", time.Second, adapter.Running)
				_ = os.Remove(hangGate)

				reqCancel()
				if gErr := <-gen1ErrCh; gErr == nil {
					t.Fatal("expected canceled first Wan Generate to return error")
				}

				waitForCondition(t, "Wan quarantine hold expiry", 2*time.Second, func() bool {
					st := arbiter.Status()
					return st.ActiveLeases == 0 && !st.ExclusiveActive
				})
				if !processAlive(pid1) {
					t.Fatalf("expected Wan worker 1 (pid=%d) to remain alive under EPERM after hold expiry", pid1)
				}

				retryRes, retryErr := adapter.Generate(context.Background(), VideoGenerateRequest{
					Model:  PresetWan21T2V13BID,
					Prompt: "r9 finding 1 wan overlapping retry",
				})
				if retryErr == nil || !errors.Is(retryErr, ErrWanWorkerFailed) || !strings.Contains(retryErr.Error(), "previous generation worker is still exiting") {
					t.Fatalf("retry Wan Generate while worker 1 alive = (%d bytes, %v), want ErrWanWorkerFailed('previous generation worker is still exiting')",
						len(retryRes.VideoBytes), retryErr)
				}
				if got := launchSeq.Load(); got != 1 {
					t.Fatalf("retry Wan Generate spawned overlapping subprocess (launchSeq=%d, want 1)", got)
				}
				if st := arbiter.Status(); st.ActiveLeases != 0 || st.ExclusiveActive {
					t.Fatalf("failed Wan retry must not leak or retain ExclusiveLease, got %+v", st)
				}
				if !adapter.Running() {
					t.Fatal("WanVideoAdapter.Running() became false while worker 1 is still alive")
				}
				if st := adapter.Status(); !st.Running || st.ActiveModel != PresetWan21T2V13BID {
					t.Fatalf("WanVideoAdapter.Status() after failed retry = (Running=%v, ActiveModel=%q), want (true, %q)",
						st.Running, st.ActiveModel, PresetWan21T2V13BID)
				}

				if closeWhileAlive {
					beforeCloseAttempts := worker1StopAttempts.Load()
					shortCtx, shortCancel := context.WithTimeout(context.Background(), 35*time.Millisecond)
					defer shortCancel()
					closeErr := adapter.Close(shortCtx)
					if !errors.Is(closeErr, context.DeadlineExceeded) {
						t.Fatalf("Wan Close(shortCtx) while worker 1 still EPERM = %v, want context.DeadlineExceeded", closeErr)
					}
					afterCloseAttempts := worker1StopAttempts.Load()
					if afterCloseAttempts <= beforeCloseAttempts {
						t.Fatalf("Wan Close did not issue fresh stop attempt to live worker 1 (attempts %d -> %d)",
							beforeCloseAttempts, afterCloseAttempts)
					}
					if !adapter.Running() {
						t.Fatal("WanVideoAdapter.Running() must remain true while worker 1 is still alive")
					}

					denySignals.Store(false)
					_ = os.Remove(holdFile)
					_ = adapter.Close(context.Background())
					waitForCondition(t, "WanVideoAdapter.Running() == false after worker 1 exit", 2*time.Second, func() bool {
						return !adapter.Running()
					})
					if st := adapter.Status(); st.Running || st.ActiveModel != "" {
						t.Fatalf("WanVideoAdapter.Status() after worker 1 exit = %+v, want idle", st)
					}
					return
				}

				_ = os.Remove(holdFile)
				waitForCondition(t, "Wan worker 1 exit and Running() == false", 2*time.Second, func() bool {
					return !adapter.Running() && !processAlive(pid1)
				})
				if st := adapter.Status(); st.Running || st.ActiveModel != "" {
					t.Fatalf("WanVideoAdapter.Status() after worker 1 exited = (Running=%v, ActiveModel=%q), want (false, \"\")",
						st.Running, st.ActiveModel)
				}

				okRes, okErr := adapter.Generate(context.Background(), VideoGenerateRequest{
					Model:  PresetWan21T2V13BID,
					Prompt: "r9 finding 1 wan clean recovery generate",
				})
				if okErr != nil || len(okRes.VideoBytes) != len(tinyMP4) {
					t.Fatalf("subsequent Wan Generate after worker 1 exited = (%d bytes, %v), want (%d bytes, nil)",
						len(okRes.VideoBytes), okErr, len(tinyMP4))
				}
				if got := launchSeq.Load(); got != 2 {
					t.Fatalf("expected Wan launchSeq == 2 after clean recovery Generate, got %d", got)
				}
				if st := arbiter.Status(); st.ActiveLeases != 0 || st.ExclusiveActive {
					t.Fatalf("expected 0 active leases after Wan recovery Generate, got %+v", st)
				}
			})
		}
	})
}

func TestMultimodalR9_Finding4_FinalPidfdSendESRCHReportsGoneWithoutFalseDeliveryCredit(t *testing.T) {
	t.Parallel()

	const targetPID = 942390

	for _, tc := range []struct {
		name             string
		openErr          error
		probeErr         error
		finalSendErr     error
		removeStatOnOpen bool
		removeStatOnSend bool
		wantOutcome      verifiedSignalOutcome
		wantSignaled     []int
	}{
		{
			name:             "OpenESRCH_ZeroCredit_CleanAfterStatGone",
			openErr:          syscall.ESRCH,
			removeStatOnOpen: true,
			wantOutcome:      signalOutcomeGone,
			wantSignaled:     nil,
		},
		{
			name:             "ProbeESRCH_ZeroCredit_CleanAfterStatGone",
			probeErr:         syscall.ESRCH,
			removeStatOnSend: true,
			wantOutcome:      signalOutcomeGone,
			wantSignaled:     nil,
		},
		{
			name:             "ProbeOK_FinalSIGKILLReturnsESRCH_ZeroCredit_CleanAfterStatGone",
			finalSendErr:     syscall.ESRCH,
			removeStatOnSend: true,
			wantOutcome:      signalOutcomeGone,
			wantSignaled:     nil,
		},
		{
			name:             "ProbeOK_FinalSIGKILLSucceeds_CreditsPID",
			removeStatOnSend: true,
			wantOutcome:      signalOutcomeSent,
			wantSignaled:     []int{targetPID},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			procRoot, leasePipeID, survDir, _ := setupR7SyntheticPipeSurvivor(t, targetPID, 1, 250, "01")
			t.Cleanup(func() { _ = os.RemoveAll(survDir) })

			var gotOutcome verifiedSignalOutcome
			var successfulKills atomic.Int32
			ops := procPipeReapOps{
				procRoot:      procRoot,
				selfPID:       os.Getpid(),
				ownUID:        uint32(os.Getuid()),
				rootStartTime: 100,
				leasePipe:     leasePipeID,
				leaseLink:     fmt.Sprintf("pipe:[%d]", leasePipeID.ino),
				now:           time.Now,
				signalKill: func(pid int, _ uint64, verifyLiveHolder func() bool) verifiedSignalOutcome {
					gotOutcome = signalPidfdVerifiedWith(
						pid,
						syscall.SIGKILL,
						verifyLiveHolder,
						func(_ int) (int, error) {
							if tc.removeStatOnOpen {
								_ = os.RemoveAll(survDir)
							}
							if tc.openErr != nil {
								return -1, tc.openErr
							}
							return 64, nil
						},
						func(_ int, sig syscall.Signal) error {
							if sig == 0 {
								if tc.probeErr != nil && tc.removeStatOnSend {
									_ = os.RemoveAll(survDir)
								}
								return tc.probeErr
							}
							if tc.removeStatOnSend {
								_ = os.RemoveAll(survDir)
							}
							if tc.finalSendErr == nil {
								successfulKills.Add(1)
							}
							return tc.finalSendErr
						},
						func(_ int) error { return nil },
					)
					return gotOutcome
				},
			}

			rep := reapProcPipeWriteHolders(ops, time.Now().Add(500*time.Millisecond))
			if gotOutcome != tc.wantOutcome {
				t.Fatalf("%s: signalPidfdVerifiedWith outcome = %v, want %v", tc.name, gotOutcome, tc.wantOutcome)
			}
			if rep.status != managedReapClean {
				t.Fatalf("%s: sweep status = %v (reason=%q), want clean", tc.name, rep.status, rep.reason)
			}
			if !slices.Equal(rep.signaledPIDs, tc.wantSignaled) {
				t.Fatalf("%s: signaledPIDs = %v (successfulKills=%d), want %v",
					tc.name, rep.signaledPIDs, successfulKills.Load(), tc.wantSignaled)
			}
		})
	}
}

func runR9ForcedRawCloseProbe(t *testing.T, recordOnlyRawGroup, alreadyCanceled bool) (mfluxCloseErr, wanCloseErr error) {
	t.Helper()
	dir := t.TempDir()
	arbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          giBFloat(1.3),
	})
	t.Cleanup(arbiter.Close)

	holdFile := filepath.Join(dir, "hold-forced-raw")
	if err := os.WriteFile(holdFile, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(holdFile) })

	// 1. MFlux forced-raw Linux waitid(WNOWAIT) simulation.
	mfluxWrapper := writeHardeningHelperWrapper(t, dir, "mock-mflux-r9f2")
	mfluxReady := filepath.Join(dir, "mflux-r9f2-ready.pid")
	mfluxBarrier := make(chan struct{})
	var mfluxCloseBarrierOnce sync.Once
	closeMFluxBarrier := func() { mfluxCloseBarrierOnce.Do(func() { close(mfluxBarrier) }) }
	t.Cleanup(closeMFluxBarrier)
	mfluxSigEntered := make(chan struct{})
	var mfluxSigOnce sync.Once
	var mfluxRawCount atomic.Int32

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
	mfluxRawDelivered := make(chan struct{})
	var mfluxRawDeliveredOnce sync.Once
	mfluxAdapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) {
		tr.forceRawPGIDForTest = true
		tr.waitRootBeforeReapFn = func(_ int) bool {
			select {
			case <-mfluxRawDelivered:
			case <-mfluxBarrier:
			}
			return true
		}
		tr.rawGroupSignalFn = func(pgid int, sig syscall.Signal) error {
			mfluxRawCount.Add(1)
			if recordOnlyRawGroup {
				return nil
			}
			if pgid > 1 {
				_ = syscall.Kill(-pgid, sig)
			}
			mfluxRawDeliveredOnce.Do(func() { close(mfluxRawDelivered) })
			return nil
		}
		tr.signalCmdFn = func(c *exec.Cmd, sig syscall.Signal) error {
			mfluxSigOnce.Do(func() { close(mfluxSigEntered) })
			<-mfluxBarrier
			return process.Signal(c, sig)
		}
	}

	mfluxDone := make(chan error, 1)
	go func() {
		_, gErr := mfluxAdapter.Generate(context.Background(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "r9 finding 2 mflux forced raw",
		})
		mfluxDone <- gErr
	}()
	_ = waitForHardeningPIDFile(t, mfluxReady, 3*time.Second)
	waitForCondition(t, "MFluxAdapter.Running() == true", time.Second, mfluxAdapter.Running)

	closeCtx, closeCancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	if alreadyCanceled {
		closeCancel()
	} else {
		defer closeCancel()
	}
	mfluxCloseErr = mfluxAdapter.Close(closeCtx)
	if recordOnlyRawGroup {
		<-mfluxSigEntered
		if mfluxRawCount.Load() < 1 {
			t.Fatal("expected forced-raw simulation to invoke rawGroupSignalFn before signalCmdFn")
		}
		if st := arbiter.Status(); st.ActiveLeases != 1 {
			t.Fatalf("MFlux must retain active lease while barrier is blocked, got %+v", st)
		}
	}
	closeMFluxBarrier()
	if finalErr := mfluxAdapter.Close(context.Background()); finalErr != nil {
		t.Fatalf("MFlux final Close: %v", finalErr)
	}
	if gErr := <-mfluxDone; gErr == nil {
		t.Fatal("expected canceled MFlux Generate to return non-nil error")
	}

	// 2. Wan forced-raw Linux waitid(WNOWAIT) simulation.
	wanWrapper := writeHardeningHelperWrapper(t, dir, "mock-wan-r9f2")
	wanReady := filepath.Join(dir, "wan-r9f2-ready.pid")
	wanBarrier := make(chan struct{})
	var wanCloseBarrierOnce sync.Once
	closeWanBarrier := func() { wanCloseBarrierOnce.Do(func() { close(wanBarrier) }) }
	t.Cleanup(closeWanBarrier)
	wanSigEntered := make(chan struct{})
	var wanSigOnce sync.Once
	var wanRawCount atomic.Int32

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
	wanRawDelivered := make(chan struct{})
	var wanRawDeliveredOnce sync.Once
	wanAdapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) {
		tr.forceRawPGIDForTest = true
		tr.waitRootBeforeReapFn = func(_ int) bool {
			select {
			case <-wanRawDelivered:
			case <-wanBarrier:
			}
			return true
		}
		tr.rawGroupSignalFn = func(pgid int, sig syscall.Signal) error {
			wanRawCount.Add(1)
			if recordOnlyRawGroup {
				return nil
			}
			if pgid > 1 {
				_ = syscall.Kill(-pgid, sig)
			}
			wanRawDeliveredOnce.Do(func() { close(wanRawDelivered) })
			return nil
		}
		tr.signalCmdFn = func(c *exec.Cmd, sig syscall.Signal) error {
			wanSigOnce.Do(func() { close(wanSigEntered) })
			<-wanBarrier
			return process.Signal(c, sig)
		}
	}

	wanDone := make(chan error, 1)
	go func() {
		_, gErr := wanAdapter.Generate(context.Background(), VideoGenerateRequest{
			Model:  PresetWan21T2V13BID,
			Prompt: "r9 finding 2 wan forced raw",
		})
		wanDone <- gErr
	}()
	_ = waitForHardeningPIDFile(t, wanReady, 3*time.Second)
	waitForCondition(t, "WanVideoAdapter.Running() == true", time.Second, wanAdapter.Running)

	wanCloseCtx, wanCloseCancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	if alreadyCanceled {
		wanCloseCancel()
	} else {
		defer wanCloseCancel()
	}
	wanCloseErr = wanAdapter.Close(wanCloseCtx)
	if recordOnlyRawGroup {
		<-wanSigEntered
		if wanRawCount.Load() < 1 {
			t.Fatal("expected Wan forced-raw simulation to invoke rawGroupSignalFn before signalCmdFn")
		}
		if st := arbiter.Status(); st.ActiveLeases != 1 || !st.ExclusiveActive {
			t.Fatalf("Wan must retain ExclusiveLease while barrier is blocked, got %+v", st)
		}
	}
	closeWanBarrier()
	if finalErr := wanAdapter.Close(context.Background()); finalErr != nil {
		t.Fatalf("Wan final Close: %v", finalErr)
	}
	if gErr := <-wanDone; gErr == nil {
		t.Fatal("expected canceled Wan Generate to return non-nil error")
	}
	return mfluxCloseErr, wanCloseErr
}

func TestMultimodalR9_Finding2_ForcedRawPreReapSignalBarrier(t *testing.T) {
	t.Run("ShortDeadlineClose_ForcedRaw", func(t *testing.T) {
		mfluxErr, wanErr := runR9ForcedRawCloseProbe(t, true, false)
		if !errors.Is(mfluxErr, context.DeadlineExceeded) {
			t.Fatalf("MFlux Close(30ms) err = %v, want context.DeadlineExceeded", mfluxErr)
		}
		if !errors.Is(wanErr, context.DeadlineExceeded) {
			t.Fatalf("Wan Close(30ms) err = %v, want context.DeadlineExceeded", wanErr)
		}
	})
	t.Run("AlreadyCanceledClose_ForcedRaw", func(t *testing.T) {
		mfluxErr, wanErr := runR9ForcedRawCloseProbe(t, true, true)
		if !errors.Is(mfluxErr, context.Canceled) {
			t.Fatalf("MFlux Close(canceledCtx) err = %v, want context.Canceled", mfluxErr)
		}
		if !errors.Is(wanErr, context.Canceled) {
			t.Fatalf("Wan Close(canceledCtx) err = %v, want context.Canceled", wanErr)
		}
	})
}

func TestMultimodalR9_Finding5_FastWaiterCompletesBeforeCallerSelectClearsState(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()

	// 1. MFluxAdapter: pause launching goroutine right after waiter.start until <-exited.
	mfluxWrapper := writeHardeningHelperWrapper(t, dir, "mock-mflux-r9f5")
	mfluxAdapter, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath:     mfluxWrapper,
		Env:            withFakeGoRaceSlice([]string{"LINGER_TEST_HARDENING_HELPER=1"}),
		RequestTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	t.Cleanup(func() { _ = mfluxAdapter.Close(context.Background()) })

	var mfluxWaiterFinishedBeforeSelect atomic.Bool
	mfluxAdapter.testAfterWaiterStart = func(exited <-chan struct{}) {
		<-exited
		mfluxWaiterFinishedBeforeSelect.Store(true)
	}

	mfluxRes, mfluxErr := mfluxAdapter.Generate(context.Background(), ImageGenerateRequest{
		Model:  PresetFlux2Klein4BID,
		Prompt: "r9 finding 5 fast waiter mflux",
	})
	if mfluxErr != nil || len(mfluxRes.ImageBytes) != len(tinyPNG) {
		t.Fatalf("MFlux Generate = (%d bytes, %v), want (%d bytes, nil)",
			len(mfluxRes.ImageBytes), mfluxErr, len(tinyPNG))
	}
	if !mfluxWaiterFinishedBeforeSelect.Load() {
		t.Fatal("expected MFlux testAfterWaiterStart hook to await waiter completion before caller select")
	}
	if mfluxAdapter.Running() {
		t.Fatal("MFluxAdapter.Running() remained true after fast waiter completed before caller select")
	}
	if st := mfluxAdapter.Status(); st.Running || st.ActiveModel != "" {
		t.Fatalf("MFluxAdapter.Status() = (Running=%v, ActiveModel=%q), want idle", st.Running, st.ActiveModel)
	}
	mfluxAdapter.mu.Lock()
	mfluxCmd, mfluxExited, mfluxDetached, mfluxModel := mfluxAdapter.cmd, mfluxAdapter.exited, mfluxAdapter.cmdDetached, mfluxAdapter.activeModel
	mfluxAdapter.mu.Unlock()
	if mfluxCmd != nil || mfluxExited != nil || mfluxDetached || mfluxModel != "" {
		t.Fatalf("MFluxAdapter slot remained populated: cmd=%v exited=%v detached=%v activeModel=%q",
			mfluxCmd, mfluxExited, mfluxDetached, mfluxModel)
	}

	// 2. WanVideoAdapter: pause launching goroutine right after waiter.start until <-exited.
	wanWrapper := writeHardeningHelperWrapper(t, dir, "mock-wan-r9f5")
	wanAdapter, err := NewWanVideoAdapter(WanVideoConfig{
		BinaryPath: wanWrapper,
		ModelDir:   filepath.Join(dir, "Wan2.1-T2V-1.3B-MLX"),
		Env: withFakeGoRaceSlice([]string{
			"LINGER_TEST_HARDENING_HELPER=1",
			"LINGER_TEST_HARDENING_KIND=wan",
		}),
		RequestTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter: %v", err)
	}
	t.Cleanup(func() { _ = wanAdapter.Close(context.Background()) })

	var wanWaiterFinishedBeforeSelect atomic.Bool
	wanAdapter.testAfterWaiterStart = func(exited <-chan struct{}) {
		<-exited
		wanWaiterFinishedBeforeSelect.Store(true)
	}

	wanRes, wanErr := wanAdapter.Generate(context.Background(), VideoGenerateRequest{
		Model:  PresetWan21T2V13BID,
		Prompt: "r9 finding 5 fast waiter wan",
	})
	if wanErr != nil || len(wanRes.VideoBytes) != len(tinyMP4) {
		t.Fatalf("Wan Generate = (%d bytes, %v), want (%d bytes, nil)",
			len(wanRes.VideoBytes), wanErr, len(tinyMP4))
	}
	if !wanWaiterFinishedBeforeSelect.Load() {
		t.Fatal("expected Wan testAfterWaiterStart hook to await waiter completion before caller select")
	}
	if wanAdapter.Running() {
		t.Fatal("WanVideoAdapter.Running() remained true after fast waiter completed before caller select")
	}
	if st := wanAdapter.Status(); st.Running || st.ActiveModel != "" {
		t.Fatalf("WanVideoAdapter.Status() = (Running=%v, ActiveModel=%q), want idle", st.Running, st.ActiveModel)
	}
	wanAdapter.mu.Lock()
	wanCmd, wanExited, wanDetached, wanModel := wanAdapter.cmd, wanAdapter.exited, wanAdapter.cmdDetached, wanAdapter.activeModel
	wanAdapter.mu.Unlock()
	if wanCmd != nil || wanExited != nil || wanDetached || wanModel != "" {
		t.Fatalf("WanVideoAdapter slot remained populated: cmd=%v exited=%v detached=%v activeModel=%q",
			wanCmd, wanExited, wanDetached, wanModel)
	}
}
