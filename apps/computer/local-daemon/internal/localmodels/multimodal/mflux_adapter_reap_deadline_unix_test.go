//go:build !windows

package multimodal

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func TestMultimodalTeardownSharedDeadlineNeverCallsUnboundedLineage(t *testing.T) {
	t.Parallel()

	t.Run("ExhaustedBudgetSkipsProcAndNeverCallsLineageWithNonPositive", func(t *testing.T) {
		now := time.Unix(1_700_000_000, 0)
		cmd := exec.Command("true")
		reapPlatformCalls := 0
		lineageCalls := 0

		res, sup := reapManagedCommandTreeSupervisedWith(cmd, managedReapHooks{
			now:       func() time.Time { return now },
			budget:    0,
			hasBudget: true,
			reapPlatform: func(_ *exec.Cmd, _ time.Time, _ func() time.Time) procPipeReapReport {
				reapPlatformCalls++
				return procPipeReapReport{status: managedReapClean}
			},
			waitEmpty:  func(_ *exec.Cmd, _ time.Duration) bool { return true },
			signalCmd:  func(_ *exec.Cmd, _ syscall.Signal) error { return nil },
			releaseCmd: func(_ *exec.Cmd) {},
			reapLineage: func(_ *exec.Cmd, b time.Duration) process.ReapReport {
				lineageCalls++
				if b <= 0 {
					t.Errorf("ReapLaunchLineage called with non-positive budget %s", b)
				}
				return process.ReapReport{}
			},
		})
		if sup != nil {
			sup.finalize()
		}
		if res.status != managedReapTimedOut {
			t.Fatalf("expected managedReapTimedOut for 0 budget, got %+v", res)
		}
		if reapPlatformCalls != 0 || lineageCalls != 0 {
			t.Fatalf("expected 0 platform and 0 lineage calls on exhausted budget, got platform=%d lineage=%d", reapPlatformCalls, lineageCalls)
		}
	})

	t.Run("MidScanDeadlineExpiryAbortsScanAndSkipsNonPositiveLineage", func(t *testing.T) {
		procRoot := t.TempDir()
		anchor := filepath.Join(t.TempDir(), "out.pipe")
		if err := os.WriteFile(anchor, []byte("p"), 0o600); err != nil {
			t.Fatal(err)
		}
		f, err := os.Open(anchor)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = f.Close() }()
		outID, _, ok := extractFilePipeInode(f)
		if !ok {
			t.Fatal("extractFilePipeInode failed")
		}

		for i := 0; i < 6; i++ {
			pid := 7100 + i
			pidDir := filepath.Join(procRoot, strconv.Itoa(pid))
			_ = os.MkdirAll(filepath.Join(pidDir, "fd"), 0o700)
			_ = os.MkdirAll(filepath.Join(pidDir, "fdinfo"), 0o700)
			stat := fmt.Sprintf("%d (w) S 1 %d %d 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 500 0 0\n", pid, pid, pid)
			_ = os.WriteFile(filepath.Join(pidDir, "stat"), []byte(stat), 0o600)
			_ = os.Symlink(anchor, filepath.Join(pidDir, "fd", "1"))
			_ = os.WriteFile(filepath.Join(pidDir, "fdinfo", "1"), []byte("pos:\t0\nflags:\t01\n"), 0o600)
		}

		var clockMu sync.Mutex
		cur := time.Unix(1_700_000_100, 0)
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

		cmd := exec.Command("true")
		signalAttempts := 0
		lineageCalls := 0

		res, sup := reapManagedCommandTreeSupervisedWith(cmd, managedReapHooks{
			now:    nowFn,
			budget: 90 * time.Millisecond,
			reapPlatform: func(_ *exec.Cmd, pipeDeadline time.Time, clk func() time.Time) procPipeReapReport {
				return reapProcPipeWriteHolders(procPipeReapOps{
					procRoot:      procRoot,
					selfPID:       5000,
					ownUID:        uint32(os.Getuid()),
					rootStartTime: 100,
					outPipe:       outID,
					now:           clk,
					signalKill: func(_ int, _ uint64, _ func() bool) verifiedSignalOutcome {
						signalAttempts++
						// Blow past the entire 90ms shared deadline on the very first PID.
						advance(150 * time.Millisecond)
						return signalOutcomeSent
					},
				}, pipeDeadline)
			},
			waitEmpty:  func(_ *exec.Cmd, _ time.Duration) bool { return true },
			signalCmd:  func(_ *exec.Cmd, _ syscall.Signal) error { return nil },
			releaseCmd: func(_ *exec.Cmd) {},
			reapLineage: func(_ *exec.Cmd, b time.Duration) process.ReapReport {
				lineageCalls++
				if b <= 0 {
					t.Errorf("ReapLaunchLineage called with non-positive budget %s", b)
				}
				return process.ReapReport{}
			},
		})
		if sup != nil {
			sup.finalize()
		}
		if res.status != managedReapTimedOut {
			t.Fatalf("expected managedReapTimedOut after mid-scan deadline expiry, got %+v", res)
		}
		if signalAttempts != 1 {
			t.Fatalf("expected per-PID deadline check to abort after 1st candidate, got %d signal attempts", signalAttempts)
		}
		if lineageCalls != 0 {
			t.Fatalf("expected ReapLaunchLineage to be skipped once shared deadline expired, got %d calls", lineageCalls)
		}
	})
}

func TestMultimodalIndependentPipeTrackingAndUnconfirmedSurvivorArbiterHold(t *testing.T) {
	t.Run("IndependentPipeAllocationFallbackAndReadDirError", func(t *testing.T) {
		procRoot := t.TempDir()
		// Case A: outPipe succeeds, leasePipe fails -> procRoot stays active and scans outPipe.
		callsA := 0
		cmdA := exec.Command("true")
		trA := prepareManagedCommandTrackerWithAlloc(cmdA, func() (*os.File, *os.File, error) {
			callsA++
			if callsA == 1 {
				return os.Pipe()
			}
			return nil, nil, errors.New("simulated EMFILE on lease pipe")
		})
		if trA.procRoot == "" {
			initLinuxProcAndLeasePipe(cmdA, trA, procRoot)
		} else {
			trA.procRoot = procRoot
		}
		trA.rootStartTime = 100
		if callsA != 2 || trA.procRoot != procRoot || trA.outR == nil || trA.leaseR != nil || len(cmdA.ExtraFiles) != 0 {
			t.Fatalf("Case A unexpected tracker state: calls=%d procRoot=%q outR=%v leaseR=%v extra=%d",
				callsA, trA.procRoot, trA.outR, trA.leaseR, len(cmdA.ExtraFiles))
		}
		afterStartManagedCommandTracker(cmdA, trA, nil, nil)
		repA := reapManagedCommandPlatform(cmdA, time.Now().Add(200*time.Millisecond), time.Now)
		releaseManagedCommandTracker(cmdA, 0)
		if repA.status != managedReapClean || !repA.ops.outPipe.valid || repA.ops.leasePipe.valid {
			t.Fatalf("Case A expected clean outPipe-only scan, got %+v", repA)
		}

		// Case B: outPipe fails, leasePipe succeeds -> procRoot stays active and scans leasePipe.
		callsB := 0
		cmdB := exec.Command("true")
		trB := prepareManagedCommandTrackerWithAlloc(cmdB, func() (*os.File, *os.File, error) {
			callsB++
			if callsB == 1 {
				return nil, nil, errors.New("simulated outPipe failure")
			}
			return os.Pipe()
		})
		if trB.leaseR == nil {
			initLinuxProcAndLeasePipe(cmdB, trB, procRoot)
		} else {
			trB.procRoot = procRoot
		}
		trB.rootStartTime = 100
		if callsB != 2 || len(cmdB.ExtraFiles) != 1 {
			t.Fatalf("Case B expected single lease allocation (calls=%d extraLen=%d)", callsB, len(cmdB.ExtraFiles))
		}
		afterStartManagedCommandTracker(cmdB, trB, nil, nil)
		repB := reapManagedCommandPlatform(cmdB, time.Now().Add(200*time.Millisecond), time.Now)
		releaseManagedCommandTracker(cmdB, 0)
		if repB.status != managedReapClean || repB.ops.outPipe.valid || !repB.ops.leasePipe.valid {
			t.Fatalf("Case B expected clean leasePipe-only scan, got %+v", repB)
		}

		// Case C: both pipes fail on Linux -> fails closed as managedReapUnknown.
		callsC := 0
		cmdC := exec.Command("true")
		trC := prepareManagedCommandTrackerWithAlloc(cmdC, func() (*os.File, *os.File, error) {
			callsC++
			return nil, nil, errors.New("simulated total EMFILE")
		})
		if trC.procRoot == "" {
			initLinuxProcAndLeasePipe(cmdC, trC, procRoot)
		} else {
			trC.procRoot = procRoot
		}
		trC.rootStartTime = 100
		if callsC != 2 {
			t.Fatalf("Case C expected 2 pipe allocation attempts, got %d", callsC)
		}
		afterStartManagedCommandTracker(cmdC, trC, nil, nil)
		repC := reapManagedCommandPlatform(cmdC, time.Now().Add(200*time.Millisecond), time.Now)
		releaseManagedCommandTracker(cmdC, 0)
		if repC.status != managedReapUnknown {
			t.Fatalf("Case C expected managedReapUnknown when both pipes fail, got %+v", repC)
		}

		// Case D: unreadable / missing procRoot fails closed as managedReapUnknown.
		r, w, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = r.Close()
			_ = w.Close()
		}()
		pID, _, _ := extractFilePipeInode(r)
		repD := reapProcPipeWriteHolders(procPipeReapOps{
			procRoot:      filepath.Join(procRoot, "nonexistent-proc"),
			selfPID:       os.Getpid(),
			ownUID:        uint32(os.Getuid()),
			rootStartTime: 100,
			outPipe:       pID,
		}, time.Now().Add(100*time.Millisecond))
		if repD.status != managedReapUnknown {
			t.Fatalf("Case D expected managedReapUnknown on ReadDir error, got %+v", repD)
		}
	})

	t.Run("MFluxAndWan_DeniedSignalFailsClosedAndHoldsMemoryArbiterLease", func(t *testing.T) {
		setupSurvivorFixture := func(t *testing.T) (procRoot string, leaseID pipeInodeID, survivorDir string) {
			t.Helper()
			procRoot = t.TempDir()
			anchor := filepath.Join(t.TempDir(), "lease.pipe")
			if err := os.WriteFile(anchor, []byte("p"), 0o600); err != nil {
				t.Fatal(err)
			}
			f, err := os.Open(anchor)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = f.Close() }()
			var ok bool
			leaseID, _, ok = extractFilePipeInode(f)
			if !ok {
				t.Fatal("extractFilePipeInode failed")
			}

			survivorDir = filepath.Join(procRoot, "8401")
			if err := os.MkdirAll(filepath.Join(survivorDir, "fd"), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(filepath.Join(survivorDir, "fdinfo"), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(survivorDir, "stat"), []byte("8401 (detached) S 1 8401 8401 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 900 0 0\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(anchor, filepath.Join(survivorDir, "fd", "3")); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(survivorDir, "fdinfo", "3"), []byte("pos:\t0\nflags:\t01\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			return procRoot, leaseID, survivorDir
		}

		// 1. Verify MFluxAdapter fails closed on EPERM survivor and keeps MemoryArbiter lease held
		// until background supervisor observes the survivor exit.
		dir := t.TempDir()
		mfluxWrapper := writeHardeningHelperWrapper(t, dir, "mock-mflux-eperm")
		procRoot, leaseID, survivorDir := setupSurvivorFixture(t)

		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(arbiter.Close)

		mfluxAdapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:     mfluxWrapper,
			Env:            withFakeGoRaceSlice([]string{"LINGER_TEST_HARDENING_HELPER=1"}),
			RequestTimeout: 5 * time.Second,
			Arbiter:        arbiter,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		t.Cleanup(func() { _ = mfluxAdapter.Close(context.Background()) })

		mfluxAdapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) {
			tr.procRoot = procRoot
			tr.rootStartTime = 100
			tr.leasePipeID = leaseID
			tr.unconfirmedHold = 2 * time.Second
			tr.signalKillFn = func(_ int, _ uint64, verify func() bool) verifiedSignalOutcome {
				if !verify() {
					return signalOutcomeGone
				}
				return signalOutcomeUnconfirmed // Simulate EPERM on live detached writer.
			}
		}

		_, genErr := mfluxAdapter.Generate(context.Background(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "eperm detached survivor must fail closed",
		})
		if genErr == nil || !errors.Is(genErr, ErrMFluxSidecarFailed) {
			t.Fatalf("expected MFluxAdapter.Generate to fail closed wrapping ErrMFluxSidecarFailed, got %v", genErr)
		}

		st := arbiter.Status()
		if st.ActiveLeases != 1 || st.ActiveMultimodalBytes == 0 || st.ActiveModality != string(ModalityImage) {
			t.Fatalf("expected MemoryArbiter lease to stay held while EPERM survivor lives, got %+v", st)
		}

		// Simulate the surviving writer finally exiting; supervisor must release the lease promptly.
		_ = os.RemoveAll(survivorDir)
		deadline := time.Now().Add(time.Second)
		for time.Now().Before(deadline) {
			if arbiter.Status().ActiveLeases == 0 {
				break
			}
			time.Sleep(15 * time.Millisecond)
		}
		if after := arbiter.Status(); after.ActiveLeases != 0 || after.ActiveMultimodalBytes != 0 {
			t.Fatalf("expected supervised cleanup to release MFlux lease after survivor exit, got %+v", after)
		}

		// 2. Verify WanVideoAdapter ExclusiveLease fails closed on EPERM survivor, blocks
		// competing resident work during the bounded hold, and releases cleanly on hold expiry.
		wanWrapper := writeHardeningHelperWrapper(t, dir, "mock-wan-eperm")
		wanProcRoot, wanLeaseID, _ := setupSurvivorFixture(t)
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
		t.Cleanup(func() { _ = wanAdapter.Close(context.Background()) })

		wanAdapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) {
			tr.procRoot = wanProcRoot
			tr.rootStartTime = 100
			tr.leasePipeID = wanLeaseID
			tr.unconfirmedHold = 160 * time.Millisecond
			tr.signalKillFn = func(_ int, _ uint64, verify func() bool) verifiedSignalOutcome {
				if !verify() {
					return signalOutcomeGone
				}
				return signalOutcomeUnconfirmed
			}
		}

		_, wanErr := wanAdapter.Generate(context.Background(), VideoGenerateRequest{
			Model:  PresetWan21T2V13BID,
			Prompt: "eperm wan survivor must fail closed and hold exclusive lease",
		})
		if wanErr == nil || !errors.Is(wanErr, ErrWanWorkerFailed) {
			t.Fatalf("expected WanVideoAdapter.Generate to fail closed wrapping ErrWanWorkerFailed, got %v", wanErr)
		}

		wanSt := arbiter.Status()
		if wanSt.ActiveLeases != 1 || !wanSt.ExclusiveActive || wanSt.ActiveMultimodalBytes == 0 {
			t.Fatalf("expected ExclusiveLease to remain active during bounded survivor quarantine, got %+v", wanSt)
		}
		if admErr := arbiter.CheckResidentAdmission(ModalityONNX); !errors.Is(admErr, ErrMemoryArbiterExclusiveLeaseActive) {
			t.Fatalf("expected competing resident admission to be blocked during Wan quarantine, got %v", admErr)
		}

		// Survivor never exits; bounded hold (160ms) must expire cleanly without wedging arbiter.
		expireDeadline := time.Now().Add(time.Second)
		for time.Now().Before(expireDeadline) {
			if arbiter.Status().ActiveLeases == 0 {
				break
			}
			time.Sleep(15 * time.Millisecond)
		}
		if finalSt := arbiter.Status(); finalSt.ActiveLeases != 0 || finalSt.ExclusiveActive {
			t.Fatalf("expected bounded survivor hold to expire and release ExclusiveLease, got %+v", finalSt)
		}
	})
}

func TestMultimodalTrackerStartPanicRollbackAndSingleOutRCloseOnTimeout(t *testing.T) {
	t.Parallel()

	t.Run("PanicDuringStartRollsBackTrackerDescriptorsAndCmdFields", func(t *testing.T) {
		var origOut, origErr bytes.Buffer
		extraR, extraW, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			_ = extraR.Close()
			_ = extraW.Close()
		}()

		cmd := exec.Command("true")
		cmd.Stdout = &origOut
		cmd.Stderr = &origErr
		cmd.ExtraFiles = []*os.File{extraR}

		var captured *managedCommandTracker
		var capturedHandles []*os.File
		var extraLenDuringPrep int
		var recovered any
		func() {
			defer func() {
				recovered = recover()
			}()
			_ = startManagedCommand(cmd, &origOut, func(c *exec.Cmd, tr *managedCommandTracker) {
				if tr.leaseR == nil {
					initLinuxProcAndLeasePipe(c, tr, t.TempDir())
				} else {
					tr.procRoot = t.TempDir()
				}
				captured = tr
				capturedHandles = []*os.File{tr.outR, tr.outW, tr.leaseR, tr.leaseW}
				extraLenDuringPrep = len(c.ExtraFiles)
			}, func(_ *exec.Cmd) error {
				panic("simulated start panic")
			})
		}()
		if recovered == nil {
			t.Fatal("expected start panic to propagate after rollback")
		}
		if extraLenDuringPrep != 2 {
			t.Fatalf("expected exactly 2 ExtraFiles entries during prep (1 caller + 1 leaseW), got %d", extraLenDuringPrep)
		}
		if _, exists := managedLaunchTrackers.Load(cmd); exists {
			t.Fatal("expected panic rollback to remove cmd from managedLaunchTrackers")
		}
		if cmd.Stdout != &origOut || cmd.Stderr != &origErr || len(cmd.ExtraFiles) != 1 || cmd.ExtraFiles[0] != extraR {
			t.Fatalf("expected cmd stdio and ExtraFiles to be restored after panic, got extraLen=%d", len(cmd.ExtraFiles))
		}
		if captured == nil || captured.outR != nil || captured.outW != nil || captured.leaseR != nil || captured.leaseW != nil {
			t.Fatalf("expected all tracker pipe descriptors to be closed and nilled on rollback: %+v", captured)
		}
		for idx, f := range capturedHandles {
			if f == nil {
				t.Fatalf("expected non-nil captured handle[%d] before rollback", idx)
			}
			if _, statErr := f.Stat(); statErr == nil {
				t.Fatalf("expected captured handle[%d] to be closed after rollback", idx)
			}
		}
	})

	t.Run("DrainTimeoutClosesOutROnceAndClearsField", func(t *testing.T) {
		cmd := exec.Command("true")
		tracker := prepareManagedCommandTracker(cmd)
		if tracker == nil || tracker.outR == nil || tracker.outW == nil {
			t.Fatal("expected allocated out pipe on tracker")
		}
		// Keep a duplicate writer open so io.Copy blocks until drain timeout closes outR.
		dupW, err := syscall.Dup(int(tracker.outW.Fd()))
		if err != nil {
			t.Fatalf("syscall.Dup: %v", err)
		}
		defer func() { _ = syscall.Close(dupW) }()

		outBuf := newBoundedOutputBuffer(1024)
		afterStartManagedCommandTracker(cmd, tracker, outBuf, nil)

		timedOut := drainAndDetachManagedCommandTracker(cmd, 15*time.Millisecond, time.Now().Add(265*time.Millisecond), time.Now)
		if timedOut {
			t.Fatal("expected outR.Close() on drain timeout to wake io.Copy within postCloseJoin")
		}
		tracker.mu.Lock()
		stillHasOutR := tracker.outR != nil
		tracker.mu.Unlock()
		if stillHasOutR {
			t.Fatal("expected tracker.outR to be nil after drainAndDetachManagedCommandTracker")
		}
	})
}
