//go:build !windows

package multimodal

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func mustExtractPipeAnchorInode3415(t *testing.T, path string) pipeInodeID {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = f.Close() }()
	id, _, ok := extractFilePipeInode(f)
	if !ok {
		t.Fatalf("extractFilePipeInode(%s) failed", path)
	}
	return id
}

func writeSyntheticProcEntry3415(
	t *testing.T,
	procRoot string,
	pid int,
	ppid int,
	procState string,
	startTicks uint64,
	writeStat bool,
	pipeTarget string,
	flagsOctal string,
) {
	t.Helper()
	pidDir := filepath.Join(procRoot, strconv.Itoa(pid))
	fdDir := filepath.Join(pidDir, "fd")
	fdinfoDir := filepath.Join(pidDir, "fdinfo")
	if err := os.MkdirAll(fdDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(fdinfoDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if writeStat {
		statLine := fmt.Sprintf("%d (worker-%d) %s %d %d %d 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 %d 0 0\n",
			pid, pid, procState, ppid, pid, pid, startTicks)
		if err := os.WriteFile(filepath.Join(pidDir, "stat"), []byte(statLine), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if pipeTarget != "" {
		if err := os.Symlink(pipeTarget, filepath.Join(fdDir, "3")); err != nil {
			t.Fatal(err)
		}
		if flagsOctal != "" {
			body := fmt.Sprintf("pos:\t0\nflags:\t%s\n", flagsOctal)
			if err := os.WriteFile(filepath.Join(fdinfoDir, "3"), []byte(body), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
}

func parseProcPathPID3415(procRoot, targetPath string) int {
	rel, err := filepath.Rel(procRoot, targetPath)
	if err != nil {
		return -1
	}
	first := rel
	if idx := slices.Index([]byte(rel), filepath.Separator); idx >= 0 {
		first = rel[:idx]
	}
	pid, err := strconv.Atoi(first)
	if err != nil {
		return -1
	}
	return pid
}

func TestMultimodal3415_ForeignUIDPreOpenSkipZeroStatAndZeroFDReads(t *testing.T) {
	t.Parallel()

	t.Run("RealStatUID_1200ForeignDirs_ZeroStatAndZeroFDReads", func(t *testing.T) {
		t.Parallel()
		procRoot := t.TempDir()
		anchor := filepath.Join(t.TempDir(), "lease.pipe")
		if err := os.WriteFile(anchor, []byte("p"), 0o600); err != nil {
			t.Fatal(err)
		}
		leaseID := mustExtractPipeAnchorInode3415(t, anchor)

		const foreignCount = 1200
		for i := 0; i < foreignCount; i++ {
			pid := 10000 + i
			// Populate every foreign-UID directory with a matching writable pipe FD
			// and post-launch stat ticks so any missed pre-open UID check would open
			// stat/fd and attempt to signal it.
			writeSyntheticProcEntry3415(t, procRoot, pid, 1, "S", 500, true, anchor, "01")
		}

		var statReads atomic.Int32
		var fdReads atomic.Int32
		var signals atomic.Int32

		// Leave pidDirUID == nil so production *syscall.Stat_t Uid extraction runs.
		rep := reapProcPipeWriteHolders(procPipeReapOps{
			procRoot:      procRoot,
			selfPID:       5000,
			ownUID:        uint32(os.Getuid()) + 1,
			rootStartTime: 200,
			leasePipe:     leaseID,
			readStatFile: func(statPath string) ([]byte, error) {
				statReads.Add(1)
				return os.ReadFile(statPath)
			},
			readFDDir: func(fdDir string) ([]os.DirEntry, error) {
				fdReads.Add(1)
				return os.ReadDir(fdDir)
			},
			signalKill: func(_ int, _ uint64, _ func() bool) verifiedSignalOutcome {
				signals.Add(1)
				return signalOutcomeSent
			},
		}, time.Now().Add(2*time.Second))

		if rep.status != managedReapClean {
			t.Fatalf("expected clean reap report, got %+v", rep)
		}
		if got := statReads.Load(); got != 0 {
			t.Fatalf("expected 0 /proc/<pid>/stat reads for %d foreign-UID dirs, got %d", foreignCount, got)
		}
		if got := fdReads.Load(); got != 0 {
			t.Fatalf("expected 0 /proc/<pid>/fd reads for %d foreign-UID dirs, got %d", foreignCount, got)
		}
		if got := signals.Load(); got != 0 || len(rep.signaledPIDs) != 0 {
			t.Fatalf("expected 0 signals for foreign-UID dirs, got calls=%d pids=%v", got, rep.signaledPIDs)
		}
	})

	t.Run("Mixed1500ForeignAndOwnUIDWriter_ZeroForeignIOAndReapsOwnWriter", func(t *testing.T) {
		t.Parallel()
		procRoot := t.TempDir()
		anchor := filepath.Join(t.TempDir(), "lease.pipe")
		if err := os.WriteFile(anchor, []byte("p"), 0o600); err != nil {
			t.Fatal(err)
		}
		leaseID := mustExtractPipeAnchorInode3415(t, anchor)

		const (
			selfPID       = 5000
			rootStart     = 200
			foreignBase   = 20000
			foreignCount  = 1500
			ownNonHolder  = 40001
			ownLiveWriter = 40002
		)
		ownUID := uint32(os.Getuid())
		foreignUID := ownUID + 777

		for i := 0; i < foreignCount; i++ {
			pid := foreignBase + i
			// Half have missing stat files; half have poison stat + writable pipe FDs.
			writeStat := i%2 == 1
			pipeTarget := ""
			if writeStat {
				pipeTarget = anchor
			}
			writeSyntheticProcEntry3415(t, procRoot, pid, 1, "S", 400, writeStat, pipeTarget, "01")
		}
		writeSyntheticProcEntry3415(t, procRoot, ownNonHolder, 1, "S", 410, true, "", "")
		writeSyntheticProcEntry3415(t, procRoot, ownLiveWriter, 1, "S", 420, true, anchor, "01")

		var foreignStatReads atomic.Int32
		var foreignFDReads atomic.Int32
		var ownStatReads atomic.Int32
		var ownFDReads atomic.Int32

		isForeignPID := func(pid int) bool {
			return pid >= foreignBase && pid < foreignBase+foreignCount
		}

		rep := reapProcPipeWriteHolders(procPipeReapOps{
			procRoot:      procRoot,
			selfPID:       selfPID,
			ownUID:        ownUID,
			rootStartTime: rootStart,
			leasePipe:     leaseID,
			pidDirUID: func(pid int, fi os.FileInfo) (uint32, bool) {
				uid, ok := extractProcDirUID(pid, fi, nil)
				if !ok {
					return 0, false
				}
				if isForeignPID(pid) {
					return foreignUID, true
				}
				return uid, true
			},
			readStatFile: func(statPath string) ([]byte, error) {
				pid := parseProcPathPID3415(procRoot, statPath)
				if isForeignPID(pid) {
					foreignStatReads.Add(1)
				} else {
					ownStatReads.Add(1)
				}
				return os.ReadFile(statPath)
			},
			readFDDir: func(fdDir string) ([]os.DirEntry, error) {
				pid := parseProcPathPID3415(procRoot, fdDir)
				if isForeignPID(pid) {
					foreignFDReads.Add(1)
				} else {
					ownFDReads.Add(1)
				}
				return os.ReadDir(fdDir)
			},
			signalKill: func(pid int, _ uint64, verify func() bool) verifiedSignalOutcome {
				if !verify() {
					return signalOutcomeGone
				}
				_ = os.RemoveAll(filepath.Join(procRoot, strconv.Itoa(pid)))
				return signalOutcomeSent
			},
		}, time.Now().Add(2*time.Second))

		if rep.status != managedReapClean {
			t.Fatalf("expected clean reap report, got %+v", rep)
		}
		if got := foreignStatReads.Load(); got != 0 {
			t.Fatalf("expected 0 foreign-UID stat opens across Pass 1 + Pass 2, got %d", got)
		}
		if got := foreignFDReads.Load(); got != 0 {
			t.Fatalf("expected 0 foreign-UID fd reads across Pass 1 + Pass 2, got %d", got)
		}
		if ownStatReads.Load() == 0 || ownFDReads.Load() == 0 {
			t.Fatalf("expected own-UID stat and fd inspection to execute, got stat=%d fd=%d",
				ownStatReads.Load(), ownFDReads.Load())
		}
		if !slices.Equal(rep.signaledPIDs, []int{ownLiveWriter}) {
			t.Fatalf("signaledPIDs = %v, want [%d]", rep.signaledPIDs, ownLiveWriter)
		}
	})
}

func TestMultimodal3415_NaturalPipeEOFFastPathAndFailClosedGuards(t *testing.T) {
	t.Parallel()

	t.Run("LiveTracker_BothPipesNaturalEOF_ZeroProcScansUnder5msAndObserverFires", func(t *testing.T) {
		t.Parallel()
		cmd := exec.Command("true")
		tr := prepareManagedCommandTracker(cmd)
		if tr == nil {
			t.Fatal("expected non-nil tracker")
		}
		initLinuxProcAndLeasePipe(cmd, tr, "/proc")
		tr.rootStartTime = 350

		// Dup child write descriptors before afterStartManagedCommandTracker closes parent write ends.
		childOutFD, err := syscall.Dup(int(tr.outW.Fd()))
		if err != nil {
			t.Fatalf("syscall.Dup(outW): %v", err)
		}
		childOutW := os.NewFile(uintptr(childOutFD), "child-out-w")
		childLeaseFD, err := syscall.Dup(int(tr.leaseW.Fd()))
		if err != nil {
			_ = childOutW.Close()
			t.Fatalf("syscall.Dup(leaseW): %v", err)
		}
		childLeaseW := os.NewFile(uintptr(childLeaseFD), "child-lease-w")

		var procScans atomic.Int32
		var observedReports []procPipeReapReport
		tr.readProcDirFn = func(dir string) ([]os.DirEntry, error) {
			procScans.Add(1)
			return os.ReadDir(dir)
		}
		tr.onPipeReapFn = func(rep procPipeReapReport) {
			observedReports = append(observedReports, rep)
		}

		var outBuf bytes.Buffer
		afterStartManagedCommandTracker(cmd, tr, &outBuf, nil)

		if _, wErr := childOutW.WriteString("hello-natural-eof\n"); wErr != nil {
			_ = childOutW.Close()
			_ = childLeaseW.Close()
			t.Fatalf("write childOutW: %v", wErr)
		}
		_ = childOutW.Close()
		_ = childLeaseW.Close()

		start := time.Now()
		res, sup := reapManagedCommandTreeSupervisedWith(cmd, managedReapHooks{
			waitEmpty:   func(_ *exec.Cmd, _ time.Duration) bool { return true },
			signalCmd:   func(_ *exec.Cmd, _ syscall.Signal) error { return nil },
			reapLineage: func(_ *exec.Cmd, _ time.Duration) process.ReapReport { return process.ReapReport{} },
			releaseCmd:  func(_ *exec.Cmd) {},
		})
		elapsed := time.Since(start)
		if sup != nil {
			sup.finalize()
		}
		if !res.clean() || sup != nil {
			t.Fatalf("expected clean reap with nil supervisor, got (res=%+v, sup=%+v)", res, sup)
		}
		if got := procScans.Load(); got != 0 {
			t.Fatalf("expected 0 /proc ReadDir scans when both pipes hit natural EOF, got %d", got)
		}
		if elapsed >= 2*naturalEOFFastPathMaxWait {
			t.Fatalf("expected natural-EOF fast-path in < %v, took %v", 2*naturalEOFFastPathMaxWait, elapsed)
		}
		if len(observedReports) != 1 || observedReports[0].status != managedReapClean || len(observedReports[0].signaledPIDs) != 0 {
			t.Fatalf("expected onPipeReap to fire once with clean empty report, got %+v", observedReports)
		}
		if !tr.outNaturalEOF.Load() || !tr.leaseNaturalEOF.Load() {
			t.Fatalf("expected both natural-EOF flags true, got out=%v lease=%v",
				tr.outNaturalEOF.Load(), tr.leaseNaturalEOF.Load())
		}
		if tr.outReaderForceClosed.Load() || tr.leaseReaderForceClosed.Load() {
			t.Fatalf("expected zero force-closed flags after natural EOF, got out=%v lease=%v",
				tr.outReaderForceClosed.Load(), tr.leaseReaderForceClosed.Load())
		}
	})

	t.Run("ForcedCloseAndOpenWriterAndFailClosedConditionsNeverBypassProcScan", func(t *testing.T) {
		t.Parallel()

		// 1. Forced close while duplicate writer remains open MUST NOT set natural EOF.
		cmdForced := exec.Command("true")
		trForced := prepareManagedCommandTracker(cmdForced)
		initLinuxProcAndLeasePipe(cmdForced, trForced, "/proc")
		trForced.rootStartTime = 250

		dupLeaseFD, err := syscall.Dup(int(trForced.leaseW.Fd()))
		if err != nil {
			t.Fatalf("syscall.Dup(leaseW): %v", err)
		}
		defer func() { _ = syscall.Close(dupLeaseFD) }()
		afterStartManagedCommandTracker(cmdForced, trForced, nil, nil)

		if trForced.awaitNaturalPipesEOF(time.Now, 2*time.Millisecond) {
			t.Fatal("awaitNaturalPipesEOF returned true while duplicate lease writer FD remained open")
		}

		// Force-close readers via drainAndDetachManagedCommandTracker; leaseNaturalEOF MUST stay false!
		_ = drainAndDetachManagedCommandTracker(cmdForced, 0, time.Now().Add(50*time.Millisecond), time.Now)
		if trForced.leaseNaturalEOF.Load() {
			t.Fatal("forced reader close falsely marked leaseNaturalEOF = true while writer remained open")
		}
		if !trForced.leaseReaderForceClosed.Load() {
			t.Fatal("expected leaseReaderForceClosed = true after forced close with open writer")
		}
		if trForced.awaitNaturalPipesEOF(time.Now, 2*time.Millisecond) {
			t.Fatal("awaitNaturalPipesEOF returned true after forced reader close")
		}

		// 2. Open writer on outPipe while leasePipe hits natural EOF MUST NOT trigger fast-path.
		cmdOpenOut := exec.Command("true")
		trOpenOut := prepareManagedCommandTracker(cmdOpenOut)
		initLinuxProcAndLeasePipe(cmdOpenOut, trOpenOut, "/proc")
		trOpenOut.rootStartTime = 250

		dupOutFD, err := syscall.Dup(int(trOpenOut.outW.Fd()))
		if err != nil {
			t.Fatalf("syscall.Dup(outW): %v", err)
		}
		defer func() { _ = syscall.Close(dupOutFD) }()
		afterStartManagedCommandTracker(cmdOpenOut, trOpenOut, nil, nil)
		t.Cleanup(func() { releaseManagedCommandTracker(cmdOpenOut, 0) })

		if trOpenOut.awaitNaturalPipesEOF(time.Now, 2*time.Millisecond) {
			t.Fatal("awaitNaturalPipesEOF returned true while outPipe writer remained open")
		}

		// 3. Non-empty unconfirmed map MUST NOT trigger Fast-Path A even if pipesNaturalEOF == true.
		emptyStage := t.TempDir()
		validPipe := pipeInodeID{dev: 1, ino: 2, valid: true}
		var unconfirmedScans atomic.Int32
		repUnconfirmed := reapProcPipeWriteHolders(procPipeReapOps{
			procRoot:        "/proc",
			selfPID:         5000,
			ownUID:          uint32(os.Getuid()),
			rootStartTime:   250,
			outPipe:         validPipe,
			leasePipe:       validPipe,
			unconfirmed:     map[int]uint64{99999999: 12345},
			pipesNaturalEOF: func(_ time.Duration) bool { return true },
			readProcDir: func(_ string) ([]os.DirEntry, error) {
				unconfirmedScans.Add(1)
				return os.ReadDir(emptyStage)
			},
			readStatFile: func(_ string) ([]byte, error) {
				return nil, os.ErrNotExist
			},
		}, time.Now().Add(200*time.Millisecond))
		if unconfirmedScans.Load() == 0 {
			t.Fatal("expected non-empty unconfirmed set to bypass Fast-Path A and execute scan/verification")
		}
		if repUnconfirmed.status != managedReapClean {
			t.Fatalf("expected ENOENT unconfirmed token to clear after verification, got %+v", repUnconfirmed)
		}

		// 4. rootStartTime == 0 MUST fail closed as managedReapUnknown even if pipesNaturalEOF == true.
		var eofCalledOnZeroRoot atomic.Bool
		repZeroRoot := reapProcPipeWriteHolders(procPipeReapOps{
			procRoot:      "/proc",
			selfPID:       5000,
			ownUID:        uint32(os.Getuid()),
			rootStartTime: 0,
			outPipe:       validPipe,
			leasePipe:     validPipe,
			pipesNaturalEOF: func(_ time.Duration) bool {
				eofCalledOnZeroRoot.Store(true)
				return true
			},
		}, time.Now().Add(200*time.Millisecond))
		if repZeroRoot.status != managedReapUnknown || eofCalledOnZeroRoot.Load() {
			t.Fatalf("rootStartTime==0 must fail closed as unknown before fast-path: status=%v eofCalled=%v",
				repZeroRoot.status, eofCalledOnZeroRoot.Load())
		}

		// 5. Missing either pipe (only outPipe valid, leasePipe invalid) MUST NOT short-circuit.
		var singlePipeScans atomic.Int32
		repSinglePipe := reapProcPipeWriteHolders(procPipeReapOps{
			procRoot:        "/proc",
			selfPID:         5000,
			ownUID:          uint32(os.Getuid()),
			rootStartTime:   250,
			outPipe:         validPipe,
			leasePipe:       pipeInodeID{},
			pipesNaturalEOF: func(_ time.Duration) bool { return true },
			readProcDir: func(_ string) ([]os.DirEntry, error) {
				singlePipeScans.Add(1)
				return os.ReadDir(emptyStage)
			},
		}, time.Now().Add(200*time.Millisecond))
		if repSinglePipe.status != managedReapClean || singlePipeScans.Load() == 0 {
			t.Fatalf("missing leasePipe must still execute /proc scan (fail-closed): status=%v scans=%d",
				repSinglePipe.status, singlePipeScans.Load())
		}
	})

	if runtime.GOOS == "linux" {
		t.Run("LiveLinuxRealSubprocess_CleanExitPerformsZeroProcDirectoryWalks", func(t *testing.T) {
			t.Parallel()
			outputBuf := newBoundedOutputBuffer(1024)
			cmd := exec.Command("/usr/bin/true")
			cmd.WaitDelay = defaultMultimodalPipeWaitDelay
			cmd.Stdout = outputBuf
			cmd.Stderr = outputBuf
			process.Prepare(cmd)

			var procScans atomic.Int32
			var observedClean atomic.Bool
			if err := startManagedCommand(cmd, outputBuf, func(_ *exec.Cmd, tr *managedCommandTracker) {
				tr.readProcDirFn = func(dir string) ([]os.DirEntry, error) {
					procScans.Add(1)
					return os.ReadDir(dir)
				}
				tr.onPipeReapFn = func(rep procPipeReapReport) {
					if rep.status == managedReapClean && len(rep.signaledPIDs) == 0 {
						observedClean.Store(true)
					}
				}
			}, process.Start); err != nil {
				t.Fatalf("startManagedCommand: %v", err)
			}
			if err := waitManagedCommand(cmd); err != nil {
				t.Fatalf("waitManagedCommand: %v", err)
			}
			res := reapManagedCommandTree(cmd)
			if !res.clean() {
				t.Fatalf("expected clean reapManagedCommandTree, got %+v", res)
			}
			if got := procScans.Load(); got != 0 {
				t.Fatalf("expected 0 /proc ReadDir walks on clean real Linux subprocess exit, got %d", got)
			}
			if !observedClean.Load() {
				t.Fatal("expected onPipeReapFn to observe clean fast-path report")
			}
		})
	}
}

func TestMultimodal3415_WithinDeadlineReleaseReserveAndZeroOverrun(t *testing.T) {
	t.Parallel()

	t.Run("SlowScanAndRetryCappedByReleaseReserveLeavePositiveReleaseBudgetInsideDeadline", func(t *testing.T) {
		t.Parallel()
		var clockMu sync.Mutex
		startAt := time.Unix(1_700_100_000, 0)
		cur := startAt
		nowFn := func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return cur
		}
		setClock := func(next time.Time) {
			clockMu.Lock()
			cur = next
			clockMu.Unlock()
		}
		advance := func(d time.Duration) {
			clockMu.Lock()
			cur = cur.Add(d)
			clockMu.Unlock()
		}

		const sharedBudget = 600 * time.Millisecond
		sharedDeadline := startAt.Add(sharedBudget)
		// For 600ms budget: releaseReserve = min(600ms/4, 250ms) = 150ms -> preReleaseDeadline = startAt + 450ms.
		wantPreReleaseDeadline := startAt.Add(450 * time.Millisecond)

		var gotPipeDeadline time.Time
		var gotRetryDeadline time.Time
		var remAtRelease time.Duration

		cmd := exec.Command("true")
		res, sup := reapManagedCommandTreeSupervisedWith(cmd, managedReapHooks{
			now:       nowFn,
			budget:    sharedBudget,
			hasBudget: true,
			reapPlatform: func(_ *exec.Cmd, pipeDeadline time.Time, _ func() time.Time) procPipeReapReport {
				gotPipeDeadline = pipeDeadline
				// Simulate a slow initial /proc scan expiring right at pipeDeadline.
				setClock(pipeDeadline)
				return procPipeReapReport{
					status:      managedReapTimedOut,
					liveHolders: 1,
					unconfirmed: 1,
					reason:      "simulated slow initial /proc scan",
					ops: procPipeReapOps{
						procRoot:      "/synthetic-proc",
						rootStartTime: 100,
						leasePipe:     pipeInodeID{dev: 1, ino: 9, valid: true},
					},
				}
			},
			waitEmpty: func(_ *exec.Cmd, _ time.Duration) bool { return true },
			signalCmd: func(_ *exec.Cmd, _ syscall.Signal) error { return nil },
			reapLineage: func(_ *exec.Cmd, b time.Duration) process.ReapReport {
				if b <= 0 {
					t.Errorf("expected positive lineage budget, got %v", b)
				}
				advance(40 * time.Millisecond)
				return process.ReapReport{}
			},
			retryPlatform: func(ops procPipeReapOps, retryDeadline time.Time) procPipeReapReport {
				gotRetryDeadline = retryDeadline
				// Consume the entire retry budget right up to preReleaseDeadline and finish clean.
				setClock(retryDeadline)
				return procPipeReapReport{
					status: managedReapClean,
					ops:    ops.cloneWithUnconfirmed(nil),
				}
			},
			releaseCmd: func(_ *exec.Cmd) {
				remAtRelease = sharedDeadline.Sub(nowFn())
				advance(25 * time.Millisecond)
			},
		})
		if sup != nil {
			sup.finalize()
		}
		if !res.clean() || sup != nil {
			t.Fatalf("expected clean teardown with positive reserved release budget, got (res=%+v, sup=%+v)", res, sup)
		}
		if !gotPipeDeadline.Before(wantPreReleaseDeadline) || !gotPipeDeadline.After(startAt) {
			t.Fatalf("pipeDeadline = %v, want strictly between %v and %v", gotPipeDeadline, startAt, wantPreReleaseDeadline)
		}
		if !gotRetryDeadline.Equal(wantPreReleaseDeadline) {
			t.Fatalf("retryDeadline = %v, want preReleaseDeadline %v", gotRetryDeadline, wantPreReleaseDeadline)
		}
		if remAtRelease < 150*time.Millisecond {
			t.Fatalf("remaining budget at releaseCmd = %v, want >= 150ms releaseReserve", remAtRelease)
		}
		if nowFn().After(sharedDeadline) {
			t.Fatalf("teardown overran shared deadline: final=%v > deadline=%v", nowFn(), sharedDeadline)
		}
	})

	t.Run("AlreadyExhaustedZeroDeadlinePerformsZeroOverrun", func(t *testing.T) {
		t.Parallel()
		fixedNow := time.Unix(1_700_100_500, 0)
		releaseGate := make(chan struct{})
		defer close(releaseGate)

		var platformCalls atomic.Int32
		cmd := exec.Command("true")
		wallStart := time.Now()
		res, sup := reapManagedCommandTreeSupervisedWith(cmd, managedReapHooks{
			now:       func() time.Time { return fixedNow },
			budget:    0,
			hasBudget: true,
			reapPlatform: func(_ *exec.Cmd, _ time.Time, _ func() time.Time) procPipeReapReport {
				platformCalls.Add(1)
				return procPipeReapReport{status: managedReapClean}
			},
			releaseCmd: func(_ *exec.Cmd) {
				<-releaseGate
			},
		})
		wallElapsed := time.Since(wallStart)
		if res.status != managedReapTimedOut || sup == nil {
			t.Fatalf("expected timed_out with non-nil supervisor on 0ms deadline, got (%+v, %+v)", res, sup)
		}
		if platformCalls.Load() != 0 {
			t.Fatalf("expected 0 platform calls on exhausted 0ms deadline, got %d", platformCalls.Load())
		}
		if wallElapsed >= 20*time.Millisecond {
			t.Fatalf("0ms deadline added %v wall wait, want ~0ms (<20ms)", wallElapsed)
		}
	})
}
