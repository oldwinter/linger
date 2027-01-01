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

func setupR7SyntheticPipeSurvivor(
	t *testing.T,
	pid int,
	ppid int,
	startTicks uint64,
	flagsOctal string,
) (procRoot string, leaseID pipeInodeID, survivorDir string, fdinfoPath string) {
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

	survivorDir = filepath.Join(procRoot, strconv.Itoa(pid))
	if err := os.MkdirAll(filepath.Join(survivorDir, "fd"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(survivorDir, "fdinfo"), 0o700); err != nil {
		t.Fatal(err)
	}
	statLine := fmt.Sprintf("%d (detached) S %d %d %d 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 %d 0 0\n",
		pid, ppid, pid, pid, startTicks)
	if err := os.WriteFile(filepath.Join(survivorDir, "stat"), []byte(statLine), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(anchor, filepath.Join(survivorDir, "fd", "3")); err != nil {
		t.Fatal(err)
	}
	fdinfoPath = filepath.Join(survivorDir, "fdinfo", "3")
	if flagsOctal != "" {
		body := fmt.Sprintf("pos:\t0\nflags:\t%s\n", flagsOctal)
		if err := os.WriteFile(fdinfoPath, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return procRoot, leaseID, survivorDir, fdinfoPath
}

func TestMultimodalR7_Finding1_MissingRootStartTimeFailsClosedWithoutSignaling(t *testing.T) {
	t.Parallel()
	const (
		selfPID      = 5000
		olderPID     = 6301
		olderStart   = 150
		validRootSt  = 200
		equalPID     = 6302
		youngerPID   = 6303
		youngerStart = 220
	)

	// 1. Missing rootStartTime (0) with a matching PPID!=selfPID writable non-CLOEXEC
	// pipe writer MUST fail closed as managedReapUnknown with ZERO signal callbacks.
	procRootMissing, leaseIDMissing, _, _ := setupR7SyntheticPipeSurvivor(t, olderPID, 1, olderStart, "01")
	var missingRootSignals atomic.Int32
	repMissing := reapProcPipeWriteHolders(procPipeReapOps{
		procRoot:      procRootMissing,
		selfPID:       selfPID,
		ownUID:        uint32(os.Getuid()),
		rootStartTime: 0,
		leasePipe:     leaseIDMissing,
		signalKill: func(_ int, _ uint64, _ func() bool) verifiedSignalOutcome {
			missingRootSignals.Add(1)
			return signalOutcomeUnconfirmed
		},
	}, time.Now().Add(200*time.Millisecond))

	if got := missingRootSignals.Load(); got != 0 {
		t.Fatalf("missing rootStartTime (0) invoked signalKill %d times on older writer, want 0", got)
	}
	if repMissing.status != managedReapUnknown {
		t.Fatalf("missing rootStartTime (0) status = %v, want managedReapUnknown (rep=%+v)", repMissing.status, repMissing)
	}

	// Also verify default post-pidfd verification rejects rootStartTime==0 even if
	// signalKill is nil (default signalPlatformVerifiedPID path).
	repDefaultSignal := reapProcPipeWriteHolders(procPipeReapOps{
		procRoot:      procRootMissing,
		selfPID:       selfPID,
		ownUID:        uint32(os.Getuid()),
		rootStartTime: 0,
		leasePipe:     leaseIDMissing,
	}, time.Now().Add(200*time.Millisecond))
	if repDefaultSignal.status != managedReapUnknown || len(repDefaultSignal.signaledPIDs) != 0 {
		t.Fatalf("default signal path with rootStartTime==0 must fail closed as unknown: %+v", repDefaultSignal)
	}

	// 2. With valid rootStartTime > 0 (200), candidate.StartTime < rootStartTime (150)
	// is excluded with 0 signal callbacks, while candidate.StartTime >= rootStartTime
	// (200 and 220) are reaped cleanly.
	procRootValid, leaseIDValid, olderDir, _ := setupR7SyntheticPipeSurvivor(t, olderPID, 1, olderStart, "01")
	anchorTarget, err := os.Readlink(filepath.Join(olderDir, "fd", "3"))
	if err != nil {
		t.Fatal(err)
	}
	addCandidate := func(pid int, startTicks uint64) {
		pDir := filepath.Join(procRootValid, strconv.Itoa(pid))
		_ = os.MkdirAll(filepath.Join(pDir, "fd"), 0o700)
		_ = os.MkdirAll(filepath.Join(pDir, "fdinfo"), 0o700)
		statLine := fmt.Sprintf("%d (child) S 1 %d %d 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 %d 0 0\n",
			pid, pid, pid, startTicks)
		_ = os.WriteFile(filepath.Join(pDir, "stat"), []byte(statLine), 0o600)
		_ = os.Symlink(anchorTarget, filepath.Join(pDir, "fd", "3"))
		_ = os.WriteFile(filepath.Join(pDir, "fdinfo", "3"), []byte("pos:\t0\nflags:\t01\n"), 0o600)
	}
	addCandidate(equalPID, validRootSt)
	addCandidate(youngerPID, youngerStart)

	var signaled []int
	repValid := reapProcPipeWriteHolders(procPipeReapOps{
		procRoot:      procRootValid,
		selfPID:       selfPID,
		ownUID:        uint32(os.Getuid()),
		rootStartTime: validRootSt,
		leasePipe:     leaseIDValid,
		signalKill: func(pid int, _ uint64, verify func() bool) verifiedSignalOutcome {
			if !verify() {
				return signalOutcomeGone
			}
			signaled = append(signaled, pid)
			_ = os.RemoveAll(filepath.Join(procRootValid, strconv.Itoa(pid)))
			return signalOutcomeSent
		},
	}, time.Now().Add(500*time.Millisecond))

	if repValid.status != managedReapClean {
		t.Fatalf("expected clean reap for post-launch writers, got %+v", repValid)
	}
	if slices.Contains(signaled, olderPID) || slices.Contains(repValid.signaledPIDs, olderPID) {
		t.Fatalf("older pre-launch writer %d (start=150 < root=200) must not be signaled: %v", olderPID, signaled)
	}
	if !slices.Contains(repValid.signaledPIDs, equalPID) || !slices.Contains(repValid.signaledPIDs, youngerPID) {
		t.Fatalf("expected equal/younger writers (%d, %d) to be reaped, got %v", equalPID, youngerPID, repValid.signaledPIDs)
	}
}

func TestMultimodalR7_Finding2_BoundedSignalReleaseAndZeroBudgetDrainJoins(t *testing.T) {
	t.Parallel()

	t.Run("StalledReleaseBarrierReleasesLeasePromptlyAndReportsUnresolvedCleanup", func(t *testing.T) {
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

		releaseEntered := make(chan struct{})
		releaseGate := make(chan struct{})
		t.Cleanup(func() {
			select {
			case <-releaseGate:
			default:
				close(releaseGate)
			}
		})

		var releaseOnce sync.Once
		cmd := exec.Command("true")
		_, sup := reapManagedCommandTreeSupervisedWith(cmd, managedReapHooks{
			budget:          20 * time.Millisecond,
			hasBudget:       true,
			unconfirmedHold: 20 * time.Millisecond,
			reapPlatform: func(_ *exec.Cmd, _ time.Time, _ func() time.Time) procPipeReapReport {
				return procPipeReapReport{
					status:      managedReapUnknown,
					unconfirmed: 1,
					reason:      "synthetic unconfirmed survivor",
				}
			},
			retryPlatform: func(ops procPipeReapOps, _ time.Time) procPipeReapReport {
				// Simulate survivor exiting mid-hold while process.Release wedges.
				return procPipeReapReport{status: managedReapClean, ops: ops}
			},
			waitEmpty:   func(_ *exec.Cmd, _ time.Duration) bool { return true },
			signalCmd:   func(_ *exec.Cmd, _ syscall.Signal) error { return nil },
			reapLineage: func(_ *exec.Cmd, _ time.Duration) process.ReapReport { return process.ReapReport{} },
			releaseCmd: func(_ *exec.Cmd) {
				releaseOnce.Do(func() { close(releaseEntered) })
				<-releaseGate
			},
		})
		if sup == nil {
			t.Fatal("expected non-nil supervisor")
		}

		var tracker supervisedCleanupTracker
		transferred, handoffErr := tracker.handOff(lease, ErrWanWorkerFailed, sup, nil)
		if !transferred || !errors.Is(handoffErr, ErrWanWorkerFailed) {
			t.Fatalf("handOff = (%v, %v), want (true, ErrWanWorkerFailed)", transferred, handoffErr)
		}

		select {
		case <-releaseEntered:
		case <-time.After(300 * time.Millisecond):
			t.Fatal("timed out waiting for supervisor finalization to invoke releaseCmd")
		}

		waitCtx, waitCancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		defer waitCancel()
		closeErr := tracker.wait(waitCtx)
		if closeErr == nil || !errors.Is(closeErr, ErrWanWorkerFailed) {
			t.Fatalf("expected tracker.wait to report unresolved process.Release timeout, got %v", closeErr)
		}
		if st := arbiter.Status(); st.ActiveLeases != 0 || st.ExclusiveActive {
			t.Fatalf("expected lease to be released promptly despite stalled process.Release, got %+v", st)
		}
	})

	t.Run("CleanTeardownWithStalledReleaseFailsClosedAndReleasesLeaseAfterHold", func(t *testing.T) {
		releaseGate := make(chan struct{})
		defer close(releaseGate)

		cmd := exec.Command("true")
		start := time.Now()
		res, sup := reapManagedCommandTreeSupervisedWith(cmd, managedReapHooks{
			budget:          25 * time.Millisecond,
			hasBudget:       true,
			unconfirmedHold: 20 * time.Millisecond,
			reapPlatform: func(_ *exec.Cmd, _ time.Time, _ func() time.Time) procPipeReapReport {
				return procPipeReapReport{status: managedReapClean}
			},
			waitEmpty:   func(_ *exec.Cmd, _ time.Duration) bool { return true },
			signalCmd:   func(_ *exec.Cmd, _ syscall.Signal) error { return nil },
			reapLineage: func(_ *exec.Cmd, _ time.Duration) process.ReapReport { return process.ReapReport{} },
			releaseCmd: func(_ *exec.Cmd) {
				<-releaseGate
			},
		})
		elapsed := time.Since(start)
		if elapsed > 180*time.Millisecond {
			t.Fatalf("clean teardown blocked on stalled releaseCmd (%v)", elapsed)
		}
		if res.status != managedReapTimedOut || sup == nil {
			t.Fatalf("expected stalled releaseCmd on clean teardown to return (timed_out, non-nil sup), got (%+v, %v)", res, sup)
		}
	})

	t.Run("PanickingReleaseHookStillReleasesLeaseAndCompletesSupervisor", func(t *testing.T) {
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

		sup := &unconfirmedCommandCleanup{
			cmd:        exec.Command("true"),
			result:     managedReapResult{status: managedReapUnknown, reason: "test panic release"},
			holdBudget: 15 * time.Millisecond,
			hooks: managedReapHooks{
				waitEmpty:   func(_ *exec.Cmd, _ time.Duration) bool { return true },
				reapLineage: func(_ *exec.Cmd, _ time.Duration) process.ReapReport { return process.ReapReport{} },
				releaseCmd: func(_ *exec.Cmd) {
					panic("simulated releaseCmd hook panic")
				},
			},
		}

		var tracker supervisedCleanupTracker
		transferred, _ := tracker.handOff(lease, ErrMFluxSidecarFailed, sup, nil)
		if !transferred {
			t.Fatal("expected handOff transfer")
		}
		waitCtx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
		defer cancel()
		waitErr := tracker.wait(waitCtx)
		if waitErr == nil || !errors.Is(waitErr, ErrMFluxSidecarFailed) {
			t.Fatalf("expected unresolved error after panicking releaseCmd, got %v", waitErr)
		}
		if st := arbiter.Status(); st.ActiveLeases != 0 {
			t.Fatalf("expected lease to be released even when releaseCmd panics, got %+v", st)
		}
	})

	t.Run("StalledSignalCmdRespectsSharedTeardownDeadline", func(t *testing.T) {
		signalGate := make(chan struct{})
		defer close(signalGate)

		cmd := exec.Command("true")
		start := time.Now()
		res, sup := reapManagedCommandTreeSupervisedWith(cmd, managedReapHooks{
			budget:          35 * time.Millisecond,
			hasBudget:       true,
			unconfirmedHold: 10 * time.Millisecond,
			reapPlatform: func(_ *exec.Cmd, _ time.Time, _ func() time.Time) procPipeReapReport {
				return procPipeReapReport{status: managedReapClean}
			},
			waitEmpty: func(_ *exec.Cmd, _ time.Duration) bool { return false },
			signalCmd: func(_ *exec.Cmd, _ syscall.Signal) error {
				<-signalGate
				return nil
			},
			reapLineage: func(_ *exec.Cmd, _ time.Duration) process.ReapReport { return process.ReapReport{} },
			releaseCmd:  func(_ *exec.Cmd) {},
		})
		elapsed := time.Since(start)
		if sup != nil {
			sup.finalize()
		}
		if elapsed > 150*time.Millisecond {
			t.Fatalf("stalled signalCmd ignored 35ms shared deadline (elapsed=%v)", elapsed)
		}
		if res.status != managedReapTimedOut {
			t.Fatalf("expected managedReapTimedOut on stalled signalCmd, got %+v", res)
		}
	})

	t.Run("ZeroBudgetDrainJoinsWaitZeroMilliseconds", func(t *testing.T) {
		cmd := exec.Command("true")
		tr := &managedCommandTracker{
			outCopyDone:    make(chan struct{}),
			leaseDrainDone: make(chan struct{}),
		}
		managedLaunchTrackers.Store(cmd, tr)
		t.Cleanup(func() { managedLaunchTrackers.Delete(cmd) })

		start := time.Now()
		res, _ := reapManagedCommandTreeSupervisedWith(cmd, managedReapHooks{
			budget:          0,
			hasBudget:       true,
			unconfirmedHold: 10 * time.Millisecond,
			waitEmpty:       func(_ *exec.Cmd, _ time.Duration) bool { return true },
			signalCmd:       func(_ *exec.Cmd, _ syscall.Signal) error { return nil },
			reapLineage:     func(_ *exec.Cmd, _ time.Duration) process.ReapReport { return process.ReapReport{} },
			releaseCmd:      func(_ *exec.Cmd) {},
		})
		elapsed := time.Since(start)
		if res.status != managedReapTimedOut {
			t.Fatalf("expected managedReapTimedOut, got %+v", res)
		}
		if elapsed >= 15*time.Millisecond {
			t.Fatalf("0ms budget drain join waited %v (expected ~0ms, not 2x15ms)", elapsed)
		}
	})
}

func TestMultimodalR7_Finding3_DeniedThenUnreadableFDInfoRetainsSurvivorAndLease(t *testing.T) {
	dir := t.TempDir()
	arbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          giBFloat(1.3),
	})
	t.Cleanup(arbiter.Close)

	// 1. MFluxAdapter: denied signal -> fdinfo becomes unreadable while stat stays alive.
	mfluxWrapper := writeHardeningHelperWrapper(t, dir, "mock-mflux-f3")
	mfluxProc, mfluxLeaseID, mfluxSurvDir, mfluxFDInfo := setupR7SyntheticPipeSurvivor(t, 8401, 1, 150, "01")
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

	var mfluxSignals atomic.Int32
	mfluxAdapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) {
		tr.procRoot = mfluxProc
		tr.rootStartTime = 100
		tr.leasePipeID = mfluxLeaseID
		tr.unconfirmedHold = 600 * time.Millisecond
		tr.signalKillFn = func(_ int, _ uint64, verify func() bool) verifiedSignalOutcome {
			if !verify() {
				return signalOutcomeGone
			}
			mfluxSignals.Add(1)
			// Simulate fdinfo becoming unreadable right after initial denied attempt.
			_ = os.Remove(mfluxFDInfo)
			return signalOutcomeUnconfirmed
		}
	}

	mfluxRes, mfluxErr := mfluxAdapter.Generate(context.Background(), ImageGenerateRequest{
		Model:  PresetFlux2Klein4BID,
		Prompt: "denied then unreadable fdinfo must fail closed",
	})
	if mfluxErr == nil || !errors.Is(mfluxErr, ErrMFluxSidecarFailed) || len(mfluxRes.ImageBytes) != 0 {
		t.Fatalf("MFlux Generate must fail closed with 0 bytes after fdinfo disappears: err=%v bytes=%d", mfluxErr, len(mfluxRes.ImageBytes))
	}
	if st := arbiter.Status(); st.ActiveLeases != 1 || st.ActiveModality != string(ModalityImage) {
		t.Fatalf("MFlux must retain MemoryArbiter lease while survivor 8401 remains in stat: %+v", st)
	}
	// Let at least 2 supervisor polls run while stat still shows (8401, 150) alive
	// and fdinfo is missing: lease MUST stay held and ZERO additional signal calls may occur.
	time.Sleep(110 * time.Millisecond)
	if st := arbiter.Status(); st.ActiveLeases != 1 {
		t.Fatalf("MFlux supervisor forgot survivor 8401 on unreadable fdinfo poll: %+v", st)
	}
	if got := mfluxSignals.Load(); got != 1 {
		t.Fatalf("expected 0 signal attempts after fdinfo became unreadable (1 total), got %d", got)
	}

	// Simulate PID 8401 exiting and PID 8401 being recycled to a different process
	// (startTicks = 999 != 150) that does NOT hold our pipe -> confirmed replaced!
	recycledStat := "8401 (other) S 1 8401 8401 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 999 0 0\n"
	if wErr := os.WriteFile(filepath.Join(mfluxSurvDir, "stat"), []byte(recycledStat), 0o600); wErr != nil {
		t.Fatal(wErr)
	}
	if closeErr := mfluxAdapter.Close(context.Background()); closeErr != nil {
		t.Fatalf("expected clean MFlux Close once PID 8401 startTime changed (confirmed replaced), got %v", closeErr)
	}
	if st := arbiter.Status(); st.ActiveLeases != 0 {
		t.Fatalf("expected 0 active leases after confirmed replacement, got %+v", st)
	}

	// 2. WanVideoAdapter: denied signal -> fdinfo removed AND stat becomes unreadable
	// (EACCES) temporarily, then ENOENT on actual exit.
	wanWrapper := writeHardeningHelperWrapper(t, dir, "mock-wan-f3")
	wanProc, wanLeaseID, wanSurvDir, wanFDInfo := setupR7SyntheticPipeSurvivor(t, 8402, 1, 150, "01")
	wanStatPath := filepath.Join(wanSurvDir, "stat")
	t.Cleanup(func() {
		_ = os.Chmod(wanStatPath, 0o600)
		_ = os.RemoveAll(wanSurvDir)
	})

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
		_ = os.Chmod(wanStatPath, 0o600)
		_ = os.RemoveAll(wanSurvDir)
		_ = wanAdapter.Close(context.Background())
	})

	var wanSignals atomic.Int32
	wanAdapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) {
		tr.procRoot = wanProc
		tr.rootStartTime = 100
		tr.leasePipeID = wanLeaseID
		tr.unconfirmedHold = 600 * time.Millisecond
		tr.signalKillFn = func(_ int, _ uint64, verify func() bool) verifiedSignalOutcome {
			if !verify() {
				return signalOutcomeGone
			}
			wanSignals.Add(1)
			_ = os.Remove(wanFDInfo)
			return signalOutcomeUnconfirmed
		}
	}

	wanRes, wanErr := wanAdapter.Generate(context.Background(), VideoGenerateRequest{
		Model:  PresetWan21T2V13BID,
		Prompt: "wan denied then unreadable fdinfo must fail closed",
	})
	if wanErr == nil || !errors.Is(wanErr, ErrWanWorkerFailed) || len(wanRes.VideoBytes) != 0 {
		t.Fatalf("Wan Generate must fail closed with 0 bytes after fdinfo disappears: err=%v bytes=%d", wanErr, len(wanRes.VideoBytes))
	}
	if st := arbiter.Status(); st.ActiveLeases != 1 || !st.ExclusiveActive {
		t.Fatalf("Wan must retain ExclusiveLease while survivor 8402 remains in stat: %+v", st)
	}

	// Make stat unreadable (EACCES) if non-root: inconclusive stat read must ALSO retain survivor!
	if os.Geteuid() != 0 {
		_ = os.Chmod(wanStatPath, 0o000)
		time.Sleep(90 * time.Millisecond)
		if st := arbiter.Status(); st.ActiveLeases != 1 || !st.ExclusiveActive {
			t.Fatalf("Wan dropped ExclusiveLease on EACCES stat read: %+v", st)
		}
		_ = os.Chmod(wanStatPath, 0o600)
	}
	if got := wanSignals.Load(); got != 1 {
		t.Fatalf("expected 0 signal attempts after Wan fdinfo became unreadable (1 total), got %d", got)
	}

	// Confirmed exit (ENOENT) releases ExclusiveLease cleanly.
	_ = os.RemoveAll(wanSurvDir)
	if closeErr := wanAdapter.Close(context.Background()); closeErr != nil {
		t.Fatalf("expected clean Wan Close after survivor ENOENT exit, got %v", closeErr)
	}
	if st := arbiter.Status(); st.ActiveLeases != 0 || st.ExclusiveActive {
		t.Fatalf("expected 0 active leases after Wan survivor ENOENT exit, got %+v", st)
	}
}

func TestMultimodalR7_Finding4_ClosePreservesQuarantineHoldInBothHandoffOrderings(t *testing.T) {
	t.Run("CloseCalledDuringActiveHold_MFluxAndWan", func(t *testing.T) {
		dir := t.TempDir()
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(arbiter.Close)

		// 1. MFluxAdapter
		mfluxWrapper := writeHardeningHelperWrapper(t, dir, "mock-mflux-f4a")
		mfluxProc, mfluxLeaseID, _, _ := setupR7SyntheticPipeSurvivor(t, 8501, 1, 150, "01")

		mfluxAdapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:     mfluxWrapper,
			Env:            withFakeGoRaceSlice([]string{"LINGER_TEST_HARDENING_HELPER=1"}),
			RequestTimeout: 5 * time.Second,
			Arbiter:        arbiter,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		mfluxAdapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) {
			tr.procRoot = mfluxProc
			tr.rootStartTime = 100
			tr.leasePipeID = mfluxLeaseID
			tr.unconfirmedHold = 260 * time.Millisecond
			tr.signalKillFn = func(_ int, _ uint64, verify func() bool) verifiedSignalOutcome {
				if !verify() {
					return signalOutcomeGone
				}
				return signalOutcomeUnconfirmed
			}
		}

		if _, genErr := mfluxAdapter.Generate(context.Background(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "mflux close during active hold",
		}); !errors.Is(genErr, ErrMFluxSidecarFailed) {
			t.Fatalf("expected MFlux Generate to fail closed with ErrMFluxSidecarFailed, got %v", genErr)
		}

		shortCtx, shortCancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
		defer shortCancel()
		shortCloseErr := mfluxAdapter.Close(shortCtx)
		if shortCloseErr == nil || !errors.Is(shortCloseErr, context.DeadlineExceeded) || !errors.Is(shortCloseErr, ErrMFluxSidecarFailed) {
			t.Fatalf("MFlux Close(shortCtx) = %v, want DeadlineExceeded + ErrMFluxSidecarFailed", shortCloseErr)
		}
		if st := arbiter.Status(); st.ActiveLeases != 1 || st.ActiveMultimodalBytes == 0 {
			t.Fatalf("MFlux Close(shortCtx) dropped lease prematurely: %+v", st)
		}
		// Competing multimodal acquisition with 0ms timeout must STILL block while MFlux quarantine holds!
		tryCtx, tryCancel := context.WithTimeout(context.Background(), 15*time.Millisecond)
		defer tryCancel()
		if competingLease, acqErr := arbiter.Acquire(tryCtx, LeaseRequest{
			Modality:           ModalityONNX,
			ModelID:            "competing-onnx",
			EstimatedPeakBytes: 2 * giB,
		}); acqErr == nil {
			competingLease.Release()
			t.Fatal("competing Acquire succeeded while MFlux quarantine lease should still be active")
		}

		// Close(longCtx) waits until quarantine hold expires and surfaces non-nil unresolved cleanup error!
		longCtx, longCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer longCancel()
		longCloseErr := mfluxAdapter.Close(longCtx)
		if longCloseErr == nil || !errors.Is(longCloseErr, ErrMFluxSidecarFailed) {
			t.Fatalf("MFlux Close(longCtx) = %v, want non-nil unresolved ErrMFluxSidecarFailed", longCloseErr)
		}
		if st := arbiter.Status(); st.ActiveLeases != 0 {
			t.Fatalf("expected MFlux lease released after bounded hold expiry, got %+v", st)
		}

		// 2. WanVideoAdapter with CheckResidentAdmission(ModalityONNX)
		wanWrapper := writeHardeningHelperWrapper(t, dir, "mock-wan-f4a")
		wanProc, wanLeaseID, _, _ := setupR7SyntheticPipeSurvivor(t, 8502, 1, 150, "01")
		wanArbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(wanArbiter.Close)

		wanAdapter, err := NewWanVideoAdapter(WanVideoConfig{
			BinaryPath: wanWrapper,
			ModelDir:   filepath.Join(dir, "Wan2.1-T2V-1.3B-MLX"),
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_HARDENING_HELPER=1",
				"LINGER_TEST_HARDENING_KIND=wan",
			}),
			RequestTimeout: 5 * time.Second,
			Arbiter:        wanArbiter,
		})
		if err != nil {
			t.Fatalf("NewWanVideoAdapter: %v", err)
		}
		wanAdapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) {
			tr.procRoot = wanProc
			tr.rootStartTime = 100
			tr.leasePipeID = wanLeaseID
			tr.unconfirmedHold = 260 * time.Millisecond
			tr.signalKillFn = func(_ int, _ uint64, verify func() bool) verifiedSignalOutcome {
				if !verify() {
					return signalOutcomeGone
				}
				return signalOutcomeUnconfirmed
			}
		}

		if _, genErr := wanAdapter.Generate(context.Background(), VideoGenerateRequest{
			Model:  PresetWan21T2V13BID,
			Prompt: "wan close during active hold",
		}); genErr == nil {
			t.Fatal("expected Wan Generate to fail closed on persistent survivor")
		}

		wanShortCtx, wanShortCancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
		defer wanShortCancel()
		wanShortErr := wanAdapter.Close(wanShortCtx)
		if wanShortErr == nil || !errors.Is(wanShortErr, context.DeadlineExceeded) || !errors.Is(wanShortErr, ErrWanWorkerFailed) {
			t.Fatalf("Wan Close(shortCtx) = %v, want DeadlineExceeded + ErrWanWorkerFailed", wanShortErr)
		}
		if st := wanArbiter.Status(); st.ActiveLeases != 1 || !st.ExclusiveActive {
			t.Fatalf("Wan Close(shortCtx) dropped ExclusiveLease prematurely: %+v", st)
		}
		if admErr := wanArbiter.CheckResidentAdmission(ModalityONNX); !errors.Is(admErr, ErrMemoryArbiterExclusiveLeaseActive) {
			t.Fatalf("expected CheckResidentAdmission(ModalityONNX) to stay blocked after Close(shortCtx), got %v", admErr)
		}

		wanLongCtx, wanLongCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer wanLongCancel()
		wanLongErr := wanAdapter.Close(wanLongCtx)
		if wanLongErr == nil || !errors.Is(wanLongErr, ErrWanWorkerFailed) {
			t.Fatalf("Wan Close(longCtx) = %v, want non-nil unresolved ErrWanWorkerFailed", wanLongErr)
		}
		if st := wanArbiter.Status(); st.ActiveLeases != 0 || st.ExclusiveActive {
			t.Fatalf("expected Wan ExclusiveLease released after bounded hold expiry, got %+v", st)
		}
	})

	t.Run("CloseWinsRaceBeforeHandoff_MFluxAndWan", func(t *testing.T) {
		dir := t.TempDir()

		// 1. WanVideoAdapter: Close() called while CLI is running (so a.closed == true
		// BEFORE Generate reaches cleanup.handOff!).
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(arbiter.Close)

		holdFile := filepath.Join(dir, "wan_race_hold.lock")
		readyFile := filepath.Join(dir, "wan_race_ready.pid")
		if err := os.WriteFile(holdFile, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(holdFile) })

		wanWrapper := writeHardeningHelperWrapper(t, dir, "mock-wan-f4b")
		wanProc, wanLeaseID, _, _ := setupR7SyntheticPipeSurvivor(t, 8601, 1, 150, "01")

		wanAdapter, err := NewWanVideoAdapter(WanVideoConfig{
			BinaryPath: wanWrapper,
			ModelDir:   filepath.Join(dir, "Wan2.1-T2V-1.3B-MLX"),
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_HARDENING_HELPER=1",
				"LINGER_TEST_HARDENING_KIND=wan",
				"LINGER_TEST_HARDENING_MODE=hang_after_setsid",
				"LINGER_TEST_READY_FILE=" + readyFile,
				"LINGER_TEST_HOLD_FILE=" + holdFile,
			}),
			RequestTimeout:      5 * time.Second,
			GracefulStopTimeout: 50 * time.Millisecond,
			Arbiter:             arbiter,
		})
		if err != nil {
			t.Fatalf("NewWanVideoAdapter: %v", err)
		}
		wanAdapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) {
			tr.procRoot = wanProc
			tr.rootStartTime = 100
			tr.leasePipeID = wanLeaseID
			tr.unconfirmedHold = 320 * time.Millisecond
			tr.signalKillFn = func(_ int, _ uint64, verify func() bool) verifiedSignalOutcome {
				if !verify() {
					return signalOutcomeGone
				}
				return signalOutcomeUnconfirmed
			}
		}

		genErrCh := make(chan error, 1)
		go func() {
			_, gErr := wanAdapter.Generate(context.Background(), VideoGenerateRequest{
				Model:  PresetWan21T2V13BID,
				Prompt: "close wins race before handoff",
			})
			genErrCh <- gErr
		}()

		_ = waitForHardeningPIDFile(t, readyFile, 3*time.Second)

		// Call Close(shortCtx) WHILE Generate is still in-flight (so wanAdapter.closed
		// becomes true BEFORE Generate reaches cleanup.handOff!). Give shortCtx 140ms so
		// stopProcess finishes (~10ms), Generate reaches handOff and returns, and Close
		// times out inside quarantine hold while keeping ExclusiveLease active!
		shortCtx, shortCancel := context.WithTimeout(context.Background(), 140*time.Millisecond)
		defer shortCancel()
		shortCloseErr := wanAdapter.Close(shortCtx)

		genErr := <-genErrCh
		if genErr == nil {
			t.Fatal("expected in-flight Wan Generate to fail closed when Close interrupted with unconfirmed survivor")
		}
		if shortCloseErr == nil || !errors.Is(shortCloseErr, context.DeadlineExceeded) {
			t.Fatalf("Wan Close(shortCtx) when Close won before handoff = %v, want DeadlineExceeded", shortCloseErr)
		}
		if st := arbiter.Status(); st.ActiveLeases != 1 || !st.ExclusiveActive {
			t.Fatalf("Wan dropped ExclusiveLease when Close won race before handoff: %+v", st)
		}
		if admErr := arbiter.CheckResidentAdmission(ModalityONNX); !errors.Is(admErr, ErrMemoryArbiterExclusiveLeaseActive) {
			t.Fatalf("expected CheckResidentAdmission(ModalityONNX) to stay blocked when Close won before handoff, got %v", admErr)
		}

		longCtx, longCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer longCancel()
		longCloseErr := wanAdapter.Close(longCtx)
		if longCloseErr == nil || !errors.Is(longCloseErr, ErrWanWorkerFailed) {
			t.Fatalf("Wan Close(longCtx) = %v, want non-nil unresolved ErrWanWorkerFailed", longCloseErr)
		}
		if st := arbiter.Status(); st.ActiveLeases != 0 || st.ExclusiveActive {
			t.Fatalf("expected Wan ExclusiveLease released after quarantine expiry, got %+v", st)
		}

		// 2. MFluxAdapter: same Close-before-handoff race ordering!
		mfluxHoldFile := filepath.Join(dir, "mflux_race_hold.lock")
		mfluxReadyFile := filepath.Join(dir, "mflux_race_ready.pid")
		if err := os.WriteFile(mfluxHoldFile, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(mfluxHoldFile) })

		mfluxWrapper := writeHardeningHelperWrapper(t, dir, "mock-mflux-f4b")
		mfluxProc, mfluxLeaseID, _, _ := setupR7SyntheticPipeSurvivor(t, 8602, 1, 150, "01")

		mfluxAdapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath: mfluxWrapper,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_HARDENING_HELPER=1",
				"LINGER_TEST_HARDENING_MODE=hang_after_setsid",
				"LINGER_TEST_READY_FILE=" + mfluxReadyFile,
				"LINGER_TEST_HOLD_FILE=" + mfluxHoldFile,
			}),
			RequestTimeout:      5 * time.Second,
			GracefulStopTimeout: 50 * time.Millisecond,
			Arbiter:             arbiter,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		mfluxAdapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) {
			tr.procRoot = mfluxProc
			tr.rootStartTime = 100
			tr.leasePipeID = mfluxLeaseID
			tr.unconfirmedHold = 320 * time.Millisecond
			tr.signalKillFn = func(_ int, _ uint64, verify func() bool) verifiedSignalOutcome {
				if !verify() {
					return signalOutcomeGone
				}
				return signalOutcomeUnconfirmed
			}
		}

		mfluxGenErrCh := make(chan error, 1)
		go func() {
			_, gErr := mfluxAdapter.Generate(context.Background(), ImageGenerateRequest{
				Model:  PresetFlux2Klein4BID,
				Prompt: "mflux close wins race before handoff",
			})
			mfluxGenErrCh <- gErr
		}()

		_ = waitForHardeningPIDFile(t, mfluxReadyFile, 3*time.Second)

		mShortCtx, mShortCancel := context.WithTimeout(context.Background(), 140*time.Millisecond)
		defer mShortCancel()
		mShortErr := mfluxAdapter.Close(mShortCtx)
		mGenErr := <-mfluxGenErrCh
		if mGenErr == nil {
			t.Fatal("expected in-flight MFlux Generate to fail closed")
		}
		if mShortErr == nil || !errors.Is(mShortErr, context.DeadlineExceeded) {
			t.Fatalf("MFlux Close(shortCtx) when Close won before handoff = %v, want DeadlineExceeded", mShortErr)
		}
		if st := arbiter.Status(); st.ActiveLeases != 1 || st.ActiveMultimodalBytes == 0 {
			t.Fatalf("MFlux dropped lease when Close won race before handoff: %+v", st)
		}
		mTryCtx, mTryCancel := context.WithTimeout(context.Background(), 15*time.Millisecond)
		defer mTryCancel()
		if competingLease, acqErr := arbiter.Acquire(mTryCtx, LeaseRequest{
			Modality:           ModalityONNX,
			ModelID:            "competing-onnx-race",
			EstimatedPeakBytes: 2 * giB,
		}); acqErr == nil {
			competingLease.Release()
			t.Fatal("competing ONNX Acquire succeeded while MFlux quarantine lease should still be active")
		}

		mLongCtx, mLongCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer mLongCancel()
		mLongErr := mfluxAdapter.Close(mLongCtx)
		if mLongErr == nil || !errors.Is(mLongErr, ErrMFluxSidecarFailed) {
			t.Fatalf("MFlux Close(longCtx) = %v, want non-nil unresolved ErrMFluxSidecarFailed", mLongErr)
		}
		if st := arbiter.Status(); st.ActiveLeases != 0 {
			t.Fatalf("expected MFlux lease released after quarantine expiry, got %+v", st)
		}
	})
}

func TestMultimodalR7_Finding7_DuplicateInitLinuxProcAndLeasePipeDoesNotLeakFirstPair(t *testing.T) {
	t.Parallel()
	extraR, extraW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = extraR.Close()
		_ = extraW.Close()
	}()

	allocCalls := 0
	cmd := exec.Command("true")
	cmd.ExtraFiles = []*os.File{extraR}
	tr := prepareManagedCommandTrackerWithAlloc(cmd, func() (*os.File, *os.File, error) {
		allocCalls++
		return os.Pipe()
	})
	if tr == nil {
		t.Fatal("expected tracker")
	}

	dir1 := t.TempDir()
	dir2 := t.TempDir()
	initLinuxProcAndLeasePipe(cmd, tr, dir1)
	firstOutR, firstOutW := tr.outR, tr.outW
	firstLeaseR, firstLeaseW := tr.leaseR, tr.leaseW
	if firstOutR == nil || firstOutW == nil || firstLeaseR == nil || firstLeaseW == nil {
		t.Fatal("expected allocated out and lease pipe pairs")
	}
	t.Cleanup(func() {
		_ = firstOutR.Close()
		_ = firstOutW.Close()
		_ = firstLeaseR.Close()
		_ = firstLeaseW.Close()
	})

	// Second call (modeling Linux preparePlatformCommandPipes followed by test setup)
	// must update procRoot without allocating a second lease pipe or growing ExtraFiles.
	initLinuxProcAndLeasePipe(cmd, tr, dir2)
	if allocCalls != 2 {
		t.Fatalf("expected exactly 2 pipe allocations (1 out + 1 lease), got %d", allocCalls)
	}
	if tr.procRoot != dir2 || tr.leaseR != firstLeaseR || tr.leaseW != firstLeaseW || len(cmd.ExtraFiles) != 2 {
		t.Fatalf("unexpected tracker after duplicate initLinuxProcAndLeasePipe: procRoot=%q extraLen=%d", tr.procRoot, len(cmd.ExtraFiles))
	}

	rollbackManagedCommandTracker(cmd, tr)

	if len(cmd.ExtraFiles) != 1 || cmd.ExtraFiles[0] != extraR {
		t.Fatalf("expected ExtraFiles restored to caller entry, got len=%d", len(cmd.ExtraFiles))
	}
	for name, f := range map[string]*os.File{
		"outR":   firstOutR,
		"outW":   firstOutW,
		"leaseR": firstLeaseR,
		"leaseW": firstLeaseW,
	} {
		if _, statErr := f.Stat(); statErr == nil {
			t.Fatalf("%s remained open after rollbackManagedCommandTracker", name)
		}
	}
}
