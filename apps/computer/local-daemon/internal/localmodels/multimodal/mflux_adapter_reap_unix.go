//go:build !windows

package multimodal

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

type managedCommandTracker struct {
	mu                     sync.Mutex
	pgid                   int
	rawPGIDEnabled         bool
	forceRawPGIDForTest    bool
	waitClaimed            bool
	rootReaped             bool
	rootStartTime          uint64
	procRoot               string
	reapBudget             time.Duration
	hasReapBudget          bool
	unconfirmedHold        time.Duration
	origStdout             io.Writer
	origStderr             io.Writer
	origExtraLen           int
	outR                   *os.File
	outW                   *os.File
	outPipeID              pipeInodeID
	outPipeLink            string
	outLivePipeTracked     bool
	outCopyDone            chan struct{}
	outReaderForceClosed   atomic.Bool
	outNaturalEOF          atomic.Bool
	leaseR                 *os.File
	leaseW                 *os.File
	leasePipeID            pipeInodeID
	leasePipeLink          string
	leaseLivePipeTracked   bool
	leaseDrainDone         chan struct{}
	leaseReaderForceClosed atomic.Bool
	leaseNaturalEOF        atomic.Bool
	pipeAllocFn            func() (*os.File, *os.File, error)
	rawGroupSignalFn       func(pgid int, sig syscall.Signal) error
	waitRootBeforeReapFn   func(pid int) bool
	processWaitFn          func(cmd *exec.Cmd) error
	readProcDirFn          func(dir string) ([]os.DirEntry, error)
	signalKillFn           func(pid int, startTime uint64, verifyLiveHolder func() bool) verifiedSignalOutcome
	signalCmdFn            func(cmd *exec.Cmd, sig syscall.Signal) error
	releaseCmdFn           func(cmd *exec.Cmd)
	onPipeReapFn           func(rep procPipeReapReport)
}

var managedLaunchTrackers sync.Map // *exec.Cmd -> *managedCommandTracker

func closeFileOnce(fp **os.File) {
	if fp == nil || *fp == nil {
		return
	}
	f := *fp
	*fp = nil
	_ = f.Close()
}

func awaitChanBounded(ch <-chan struct{}, budget time.Duration) bool {
	if ch == nil {
		return true
	}
	select {
	case <-ch:
		return true
	default:
	}
	if budget <= 0 {
		return false
	}
	timer := time.NewTimer(budget)
	defer timer.Stop()
	select {
	case <-ch:
		return true
	case <-timer.C:
		return false
	}
}

func extractFilePipeInode(f *os.File) (pipeInodeID, string, bool) {
	if f == nil {
		return pipeInodeID{}, "", false
	}
	fi, err := f.Stat()
	if err != nil {
		return pipeInodeID{}, "", false
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok || st.Ino == 0 {
		return pipeInodeID{}, "", false
	}
	dev, ino := statDevIno(st)
	return pipeInodeID{dev: dev, ino: ino, valid: true}, fmt.Sprintf("pipe:[%d]", ino), true
}

func prepareManagedCommandTracker(cmd *exec.Cmd) *managedCommandTracker {
	return prepareManagedCommandTrackerWithAlloc(cmd, nil)
}

func prepareManagedCommandTrackerWithAlloc(
	cmd *exec.Cmd,
	pipeAlloc func() (*os.File, *os.File, error),
) *managedCommandTracker {
	if cmd == nil {
		return nil
	}
	if pipeAlloc == nil {
		pipeAlloc = os.Pipe
	}
	tracker := &managedCommandTracker{
		origStdout:   cmd.Stdout,
		origStderr:   cmd.Stderr,
		origExtraLen: len(cmd.ExtraFiles),
		pipeAllocFn:  pipeAlloc,
	}
	if outR, outW, err := pipeAlloc(); err == nil {
		tracker.outR = outR
		tracker.outW = outW
		cmd.Stdout = outW
		cmd.Stderr = outW
	}
	preparePlatformCommandPipes(cmd, tracker)
	managedLaunchTrackers.Store(cmd, tracker)
	return tracker
}

func initLinuxProcAndLeasePipe(cmd *exec.Cmd, tracker *managedCommandTracker, procRoot string) {
	if cmd == nil || tracker == nil {
		return
	}
	// Keep procRoot active unconditionally so stdout/stderr pipe write-holder
	// scanning still runs even when lease-pipe allocation fails (P2-5).
	tracker.procRoot = procRoot
	if tracker.leaseR != nil || tracker.leaseW != nil {
		return
	}
	allocPipe := tracker.pipeAllocFn
	if allocPipe == nil {
		allocPipe = os.Pipe
	}
	leaseR, leaseW, err := allocPipe()
	if err != nil {
		return
	}
	tracker.leaseR = leaseR
	tracker.leaseW = leaseW
	cmd.ExtraFiles = append(cmd.ExtraFiles, leaseW)
}

func rollbackManagedCommandTracker(cmd *exec.Cmd, tracker *managedCommandTracker) {
	if tracker == nil {
		if cmd != nil {
			managedLaunchTrackers.Delete(cmd)
		}
		return
	}
	tracker.mu.Lock()
	tracker.rawPGIDEnabled = false
	tracker.rootReaped = true
	tracker.outReaderForceClosed.Store(true)
	tracker.leaseReaderForceClosed.Store(true)
	closeFileOnce(&tracker.outW)
	closeFileOnce(&tracker.leaseW)
	closeFileOnce(&tracker.outR)
	closeFileOnce(&tracker.leaseR)
	origStdout := tracker.origStdout
	origStderr := tracker.origStderr
	origExtraLen := tracker.origExtraLen
	tracker.mu.Unlock()

	if cmd != nil {
		cmd.Stdout = origStdout
		cmd.Stderr = origStderr
		if len(cmd.ExtraFiles) > origExtraLen {
			cmd.ExtraFiles = cmd.ExtraFiles[:origExtraLen]
		}
		managedLaunchTrackers.Delete(cmd)
	}
}

func startManagedCommand(
	cmd *exec.Cmd,
	outputBuf io.Writer,
	prepHook func(*exec.Cmd, *managedCommandTracker),
	startFn func(*exec.Cmd) error,
) error {
	if startFn == nil {
		startFn = process.Start
	}
	tracker := prepareManagedCommandTracker(cmd)
	handoffDone := false
	defer func() {
		if !handoffDone {
			rollbackManagedCommandTracker(cmd, tracker)
		}
	}()
	if prepHook != nil && tracker != nil {
		prepHook(cmd, tracker)
	}
	startErr := startFn(cmd)
	afterStartManagedCommandTracker(cmd, tracker, outputBuf, startErr)
	handoffDone = true
	return startErr
}

func readProcStartTimeForPID(procRoot string, pid int) (uint64, bool) {
	if procRoot == "" || pid <= 1 {
		return 0, false
	}
	raw, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "stat"))
	if err != nil {
		return 0, false
	}
	_, _, startTicks, ok := parseProcStatInfo(string(raw))
	return startTicks, ok && startTicks > 0
}

func (t *managedCommandTracker) captureRootStartTimeIfUnset(pid int) {
	if t == nil || pid <= 1 {
		return
	}
	t.mu.Lock()
	alreadySet := t.rootStartTime > 0
	procRoot := t.procRoot
	t.mu.Unlock()
	if alreadySet || procRoot != "/proc" {
		return
	}
	if startTicks, ok := readProcStartTimeForPID(procRoot, pid); ok {
		t.mu.Lock()
		if t.rootStartTime == 0 {
			t.rootStartTime = startTicks
		}
		t.mu.Unlock()
	}
}

func afterStartManagedCommandTracker(
	cmd *exec.Cmd,
	tracker *managedCommandTracker,
	outputBuf io.Writer,
	startErr error,
) {
	if tracker == nil {
		return
	}
	if startErr != nil {
		rollbackManagedCommandTracker(cmd, tracker)
		return
	}

	tracker.mu.Lock()
	if !tracker.outPipeID.valid {
		pipeSrc := tracker.outW
		if pipeSrc == nil {
			pipeSrc = tracker.outR
		}
		if id, link, ok := extractFilePipeInode(pipeSrc); ok {
			tracker.outPipeID = id
			tracker.outPipeLink = link
			tracker.outLivePipeTracked = tracker.outR != nil
		}
	}
	if !tracker.leasePipeID.valid {
		leaseSrc := tracker.leaseW
		if leaseSrc == nil {
			leaseSrc = tracker.leaseR
		}
		if id, link, ok := extractFilePipeInode(leaseSrc); ok {
			tracker.leasePipeID = id
			tracker.leasePipeLink = link
			tracker.leaseLivePipeTracked = tracker.leaseR != nil
		}
	}
	closeFileOnce(&tracker.outW)
	closeFileOnce(&tracker.leaseW)
	rootPID := 0
	if cmd != nil && cmd.Process != nil && cmd.Process.Pid > 1 {
		rootPID = cmd.Process.Pid
		tracker.pgid = rootPID
		if platformSupportsRawPreReapGroupKill() || tracker.forceRawPGIDForTest {
			tracker.rawPGIDEnabled = true
		} else {
			tracker.rawPGIDEnabled = false
			tracker.rootReaped = true
		}
	} else {
		tracker.rawPGIDEnabled = false
		tracker.rootReaped = true
	}
	procRoot := tracker.procRoot
	needRootStart := tracker.rootStartTime == 0 && procRoot == "/proc" && rootPID > 1
	outR := tracker.outR
	leaseR := tracker.leaseR
	if outR != nil {
		tracker.outCopyDone = make(chan struct{})
	}
	if leaseR != nil {
		tracker.leaseDrainDone = make(chan struct{})
	}
	outDone := tracker.outCopyDone
	leaseDone := tracker.leaseDrainDone
	tracker.mu.Unlock()

	if needRootStart {
		if startTicks, ok := readProcStartTimeForPID(procRoot, rootPID); ok {
			tracker.mu.Lock()
			if tracker.rootStartTime == 0 {
				tracker.rootStartTime = startTicks
			}
			tracker.mu.Unlock()
		}
	}

	if outR != nil {
		dst := outputBuf
		if dst == nil {
			dst = io.Discard
		}
		go func() {
			_, copyErr := io.Copy(dst, outR)
			if copyErr == nil && !tracker.outReaderForceClosed.Load() {
				tracker.outNaturalEOF.Store(true)
			}
			close(outDone)
		}()
	}
	if leaseR != nil {
		go func() {
			_, copyErr := io.Copy(io.Discard, leaseR)
			if copyErr == nil && !tracker.leaseReaderForceClosed.Load() {
				tracker.leaseNaturalEOF.Store(true)
			}
			close(leaseDone)
		}()
	}
}

func (t *managedCommandTracker) sendRawGroupSignalLocked(sig syscall.Signal) error {
	if t.pgid <= 1 || !t.rawPGIDEnabled || t.rootReaped {
		return nil
	}
	if t.rawGroupSignalFn != nil {
		return t.rawGroupSignalFn(t.pgid, sig)
	}
	if !platformSupportsRawPreReapGroupKill() {
		return nil
	}
	err := syscall.Kill(-t.pgid, sig)
	if errors.Is(err, syscall.ESRCH) {
		return nil
	}
	return err
}

func signalManagedCommandGroup(cmd *exec.Cmd, sig syscall.Signal) {
	if cmd == nil {
		return
	}
	v, ok := managedLaunchTrackers.Load(cmd)
	if !ok {
		return
	}
	tracker := v.(*managedCommandTracker)
	tracker.mu.Lock()
	defer tracker.mu.Unlock()
	_ = tracker.sendRawGroupSignalLocked(sig)
}

func waitManagedCommand(cmd *exec.Cmd) error {
	var tracker *managedCommandTracker
	if cmd != nil {
		if v, ok := managedLaunchTrackers.Load(cmd); ok {
			tracker = v.(*managedCommandTracker)
		}
	}
	waitFn := process.Wait
	if tracker != nil {
		tracker.mu.Lock()
		claimPreWait := !tracker.waitClaimed && tracker.rawPGIDEnabled && !tracker.rootReaped && tracker.pgid > 1
		if tracker.waitClaimed {
			tracker.rawPGIDEnabled = false
			tracker.rootReaped = true
		}
		tracker.waitClaimed = true
		pgid := tracker.pgid
		waitBeforeReap := tracker.waitRootBeforeReapFn
		if tracker.processWaitFn != nil {
			waitFn = tracker.processWaitFn
		}
		tracker.mu.Unlock()

		if waitBeforeReap == nil {
			waitBeforeReap = waitPlatformRootExitedBeforeReap
		}
		if claimPreWait {
			// On Linux, waitid(WNOWAIT) blocks until rootPID enters zombie state
			// WITHOUT reaping it, allowing an atomic PID-reuse-free SIGKILL of
			// the dedicated Setpgid group before cmd.Wait() consumes rootPID.
			preWaitOK := waitBeforeReap(pgid)
			if preWaitOK {
				tracker.captureRootStartTimeIfUnset(pgid)
			}
			tracker.mu.Lock()
			if preWaitOK && tracker.rawPGIDEnabled && !tracker.rootReaped && tracker.pgid > 1 {
				_ = tracker.sendRawGroupSignalLocked(syscall.SIGKILL)
			}
			// Always disable raw -pgid signaling under tracker.mu BEFORE entering
			// any potentially consuming process.Wait, including waitid failure paths.
			tracker.rawPGIDEnabled = false
			tracker.rootReaped = true
			tracker.mu.Unlock()
		} else {
			tracker.mu.Lock()
			tracker.rawPGIDEnabled = false
			tracker.rootReaped = true
			tracker.mu.Unlock()
		}
	}

	waitErr := waitFn(cmd)

	if tracker != nil {
		tracker.mu.Lock()
		tracker.rawPGIDEnabled = false
		tracker.rootReaped = true
		tracker.mu.Unlock()
	}
	return waitErr
}

func lookupManagedTrackerOverrides(cmd *exec.Cmd) managedTrackerHookOverrides {
	if cmd == nil {
		return managedTrackerHookOverrides{}
	}
	v, ok := managedLaunchTrackers.Load(cmd)
	if !ok {
		return managedTrackerHookOverrides{}
	}
	tracker := v.(*managedCommandTracker)
	tracker.mu.Lock()
	defer tracker.mu.Unlock()
	return managedTrackerHookOverrides{
		reapBudget:      tracker.reapBudget,
		hasReapBudget:   tracker.hasReapBudget,
		unconfirmedHold: tracker.unconfirmedHold,
		signalCmd:       tracker.signalCmdFn,
		releaseCmd:      tracker.releaseCmdFn,
		onPipeReap:      tracker.onPipeReapFn,
	}
}

func (t *managedCommandTracker) awaitNaturalPipesEOF(nowFn func() time.Time, maxWait time.Duration) bool {
	if t == nil {
		return false
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	t.mu.Lock()
	eligible := t.procRoot == "/proc" &&
		t.outLivePipeTracked &&
		t.leaseLivePipeTracked &&
		t.outPipeID.valid &&
		t.leasePipeID.valid &&
		t.outCopyDone != nil &&
		t.leaseDrainDone != nil
	outDone := t.outCopyDone
	leaseDone := t.leaseDrainDone
	t.mu.Unlock()
	if !eligible {
		return false
	}
	if t.outReaderForceClosed.Load() || t.leaseReaderForceClosed.Load() {
		return false
	}
	if t.outNaturalEOF.Load() && t.leaseNaturalEOF.Load() {
		return !t.outReaderForceClosed.Load() && !t.leaseReaderForceClosed.Load()
	}
	if maxWait <= 0 {
		return false
	}
	waitDeadline := nowFn().Add(maxWait)
	if !awaitChanBounded(outDone, max(time.Duration(0), waitDeadline.Sub(nowFn()))) {
		return false
	}
	if !t.outNaturalEOF.Load() || t.outReaderForceClosed.Load() {
		return false
	}
	if !awaitChanBounded(leaseDone, max(time.Duration(0), waitDeadline.Sub(nowFn()))) {
		return false
	}
	return t.outNaturalEOF.Load() &&
		t.leaseNaturalEOF.Load() &&
		!t.outReaderForceClosed.Load() &&
		!t.leaseReaderForceClosed.Load()
}

func snapshotManagedTrackerPipeOps(cmd *exec.Cmd, now func() time.Time) procPipeReapOps {
	if cmd == nil {
		return procPipeReapOps{}
	}
	v, ok := managedLaunchTrackers.Load(cmd)
	if !ok {
		return procPipeReapOps{}
	}
	tracker := v.(*managedCommandTracker)
	tracker.mu.Lock()
	tracker.rawPGIDEnabled = false
	tracker.rootReaped = true
	procRoot := tracker.procRoot
	rootStartTime := tracker.rootStartTime
	outPipe := tracker.outPipeID
	outLink := tracker.outPipeLink
	leasePipe := tracker.leasePipeID
	leaseLink := tracker.leasePipeLink
	liveBoth := procRoot == "/proc" &&
		tracker.outLivePipeTracked &&
		tracker.leaseLivePipeTracked &&
		outPipe.valid &&
		leasePipe.valid &&
		tracker.outCopyDone != nil &&
		tracker.leaseDrainDone != nil
	readProcDir := tracker.readProcDirFn
	signalKill := tracker.signalKillFn
	tracker.mu.Unlock()

	var pipesNaturalEOF func(time.Duration) bool
	if liveBoth {
		pipesNaturalEOF = func(maxWait time.Duration) bool {
			return tracker.awaitNaturalPipesEOF(now, maxWait)
		}
	}
	return procPipeReapOps{
		procRoot:        procRoot,
		selfPID:         os.Getpid(),
		ownUID:          uint32(os.Getuid()),
		rootStartTime:   rootStartTime,
		outPipe:         outPipe,
		outLink:         outLink,
		leasePipe:       leasePipe,
		leaseLink:       leaseLink,
		now:             now,
		pipesNaturalEOF: pipesNaturalEOF,
		readProcDir:     readProcDir,
		signalKill:      signalKill,
	}
}

func reapManagedCommandPlatform(cmd *exec.Cmd, deadline time.Time, now func() time.Time) procPipeReapReport {
	ops := snapshotManagedTrackerPipeOps(cmd, now)
	if ops.procRoot == "" {
		return procPipeReapReport{status: managedReapClean, ops: ops}
	}
	return reapProcPipeWriteHolders(ops, deadline)
}

func retryProcPipeReapOps(ops procPipeReapOps, deadline time.Time) procPipeReapReport {
	if ops.procRoot == "" {
		return procPipeReapReport{status: managedReapClean, ops: ops}
	}
	return reapProcPipeWriteHolders(ops, deadline)
}

func drainAndDetachManagedCommandTracker(
	cmd *exec.Cmd,
	drainWait time.Duration,
	deadline time.Time,
	nowFn func() time.Time,
) bool {
	if cmd == nil {
		return false
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	v, ok := managedLaunchTrackers.LoadAndDelete(cmd)
	if !ok {
		return false
	}
	tracker := v.(*managedCommandTracker)
	tracker.mu.Lock()
	tracker.rawPGIDEnabled = false
	tracker.rootReaped = true
	outR := tracker.outR
	outDone := tracker.outCopyDone
	leaseR := tracker.leaseR
	leaseDone := tracker.leaseDrainDone
	tracker.outR = nil
	tracker.leaseR = nil
	closeFileOnce(&tracker.outW)
	closeFileOnce(&tracker.leaseW)
	tracker.mu.Unlock()

	remainingJoinBudget := func() time.Duration {
		rem := deadline.Sub(nowFn())
		if rem <= 0 {
			return 0
		}
		return min(rem, maxPostCloseDrainJoinBound)
	}

	markForceCloseIfPending := func(done <-chan struct{}, flag *atomic.Bool, f *os.File) {
		if f == nil {
			return
		}
		if done == nil {
			flag.Store(true)
			return
		}
		select {
		case <-done:
		default:
			flag.Store(true)
		}
	}

	drainTimedOut := false
	if outDone != nil {
		effectiveWait := min(max(drainWait, 0), max(time.Duration(0), deadline.Sub(nowFn())))
		if effectiveWait > 0 {
			timer := time.NewTimer(effectiveWait)
			select {
			case <-outDone:
				timer.Stop()
			case <-timer.C:
				tracker.outReaderForceClosed.Store(true)
				closeFileOnce(&outR)
				if !awaitChanBounded(outDone, remainingJoinBudget()) {
					drainTimedOut = true
				}
			}
		} else {
			markForceCloseIfPending(outDone, &tracker.outReaderForceClosed, outR)
			closeFileOnce(&outR)
			if !awaitChanBounded(outDone, remainingJoinBudget()) {
				drainTimedOut = true
			}
		}
	}
	markForceCloseIfPending(outDone, &tracker.outReaderForceClosed, outR)
	closeFileOnce(&outR)
	markForceCloseIfPending(leaseDone, &tracker.leaseReaderForceClosed, leaseR)
	closeFileOnce(&leaseR)
	if leaseDone != nil && !awaitChanBounded(leaseDone, remainingJoinBudget()) {
		drainTimedOut = true
	}
	return drainTimedOut
}

func releaseManagedCommandTracker(cmd *exec.Cmd, drainBudget time.Duration) {
	grace := max(drainBudget, 0)
	_ = drainAndDetachManagedCommandTracker(cmd, grace, time.Now().Add(grace+maxPostCloseDrainJoinBound), time.Now)
}

func reapManagedCommandTree(cmd *exec.Cmd) managedReapResult {
	res, sup := reapManagedCommandTreeSupervised(cmd)
	if sup != nil {
		sup.finalize()
	}
	return res
}

func killSidecarGroup(cmd *exec.Cmd) error {
	if cmd == nil {
		return nil
	}
	signalManagedCommandGroup(cmd, syscall.SIGKILL)
	return signalManagedProcessCmd(cmd, syscall.SIGKILL)
}
