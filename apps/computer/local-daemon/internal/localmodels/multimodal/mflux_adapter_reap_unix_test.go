//go:build !windows

package multimodal

import (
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

func TestMultimodalPGIDKillBeforeReapAndPostReapLatchInvariant(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	t.Run("PlatformDefaultAndVerifiedGroupReap", func(t *testing.T) {
		dir := t.TempDir()
		grandchildFile := filepath.Join(dir, "pgid_grandchild.pid")

		outputBuf := newBoundedOutputBuffer(maxCapturedCLIOutputBytes)
		cmd := exec.Command(exe)
		cmd.Env = buildTrackedMultimodalCLIEnv(os.Environ(), withFakeGoRaceSlice([]string{
			"LINGER_TEST_MFLUX_HELPER=1",
			"LINGER_TEST_SLEEP_MS=2000",
			"LINGER_TEST_SPAWN_GRANDCHILD_FILE=" + grandchildFile,
		}), exe, nil)
		cmd.WaitDelay = defaultMultimodalPipeWaitDelay
		cmd.Stdout = outputBuf
		cmd.Stderr = outputBuf
		process.Prepare(cmd)

		var rawCalls atomic.Int32
		var postWaitRawCalls atomic.Int32
		var allowLiveForward atomic.Bool
		allowLiveForward.Store(true)
		t.Cleanup(func() { allowLiveForward.Store(false) })

		var capturedTracker *managedCommandTracker
		if startErr := startManagedCommand(cmd, outputBuf, func(_ *exec.Cmd, tr *managedCommandTracker) {
			capturedTracker = tr
			tr.rawGroupSignalFn = func(pgid int, sig syscall.Signal) error {
				rawCalls.Add(1)
				if allowLiveForward.Load() && platformSupportsRawPreReapGroupKill() && pgid > 1 {
					_ = syscall.Kill(-pgid, sig)
				}
				return nil
			}
		}, process.Start); startErr != nil {
			t.Fatalf("startManagedCommand: %v", startErr)
		}

		if runtime.GOOS != "linux" {
			v, ok := managedLaunchTrackers.Load(cmd)
			if !ok {
				t.Fatal("missing tracker after start")
			}
			tr := v.(*managedCommandTracker)
			tr.mu.Lock()
			rawEnabled := tr.rawPGIDEnabled
			latched := tr.rootReaped
			tr.mu.Unlock()
			if rawEnabled || !latched {
				t.Fatalf("non-Linux must disable raw -pgid from birth: rawPGIDEnabled=%v rootReaped=%v", rawEnabled, latched)
			}
		}

		grandchildPID := waitForHardeningPIDFile(t, grandchildFile, 4*time.Second)
		if !processAlive(grandchildPID) {
			t.Fatalf("expected same-PGID grandchild %d to be alive before kill", grandchildPID)
		}

		_ = killSidecarGroup(cmd)
		_ = waitManagedCommand(cmd)
		allowLiveForward.Store(false)
		rawAfterWait := rawCalls.Load()

		// Switch to a strictly record-only hook (zero syscall.Kill in body) BEFORE
		// exercising any post-wait regression signal paths so a regressed latch can
		// never signal a recycled PGID.
		if capturedTracker != nil {
			capturedTracker.mu.Lock()
			capturedTracker.rawGroupSignalFn = func(_ int, _ syscall.Signal) error {
				postWaitRawCalls.Add(1)
				return nil
			}
			capturedTracker.mu.Unlock()
		}

		// Post-wait signals must never invoke raw -pgid delivery on any OS.
		signalManagedCommandGroup(cmd, syscall.SIGTERM)
		signalManagedCommandGroup(cmd, syscall.SIGKILL)
		if got := postWaitRawCalls.Load(); got != 0 {
			t.Fatalf("post-wait signalManagedCommandGroup invoked raw -pgid %d times, want 0", got)
		}
		if got := rawCalls.Load(); got != rawAfterWait {
			t.Fatalf("post-wait signalManagedCommandGroup invoked live hook (%d -> %d)", rawAfterWait, got)
		}
		if runtime.GOOS != "linux" && rawAfterWait != 0 {
			t.Fatalf("non-Linux invoked raw -pgid %d times, want 0", rawAfterWait)
		}

		reapRes := reapManagedCommandTree(cmd)
		if !reapRes.clean() {
			t.Fatalf("expected clean reap, got %+v", reapRes)
		}
		if _, stillPresent := managedLaunchTrackers.Load(cmd); stillPresent {
			t.Fatal("expected tracker entry to be deleted after reapManagedCommandTree")
		}
		assertGrandchildReaped(t, grandchildPID, 2*time.Second)
	})

	t.Run("PostWaitLatchRegression_StrictlyRecordOnlyHookFromBirth", func(t *testing.T) {
		outputBuf := newBoundedOutputBuffer(maxCapturedCLIOutputBytes)
		cmd := exec.Command(exe)
		cmd.Env = buildTrackedMultimodalCLIEnv(os.Environ(), withFakeGoRaceSlice([]string{
			"LINGER_TEST_MFLUX_HELPER=1",
			"--prompt=post-wait-record-only",
		}), exe, nil)
		cmd.Args = append(cmd.Args,
			"--model", "flux2-klein-4b",
			"--prompt=post-wait-record-only",
			"--width", "512",
			"--height", "512",
			"--steps", "4",
			"--output", filepath.Join(t.TempDir(), "out.png"),
		)
		cmd.WaitDelay = defaultMultimodalPipeWaitDelay
		cmd.Stdout = outputBuf
		cmd.Stderr = outputBuf
		process.Prepare(cmd)

		var preWaitCalls atomic.Int32
		var postWaitPhase atomic.Bool
		var postWaitCalls atomic.Int32
		var postWaitVerifiedSignalCalls atomic.Int32

		if startErr := startManagedCommand(cmd, outputBuf, func(_ *exec.Cmd, tr *managedCommandTracker) {
			tr.forceRawPGIDForTest = true
			tr.rawGroupSignalFn = func(_ int, _ syscall.Signal) error {
				if postWaitPhase.Load() {
					postWaitCalls.Add(1)
				} else {
					preWaitCalls.Add(1)
				}
				return nil
			}
			tr.signalCmdFn = func(_ *exec.Cmd, _ syscall.Signal) error {
				if postWaitPhase.Load() {
					postWaitVerifiedSignalCalls.Add(1)
				}
				return nil
			}
		}, process.Start); startErr != nil {
			t.Fatalf("startManagedCommand: %v", startErr)
		}
		t.Cleanup(func() { _ = reapManagedCommandTree(cmd) })

		_ = waitManagedCommand(cmd)
		postWaitPhase.Store(true)

		signalManagedCommandGroup(cmd, syscall.SIGTERM)
		signalManagedCommandGroup(cmd, syscall.SIGKILL)
		_ = killSidecarGroup(cmd)
		if got := postWaitCalls.Load(); got != 0 {
			t.Fatalf("expected 0 post-wait raw group signal callbacks, got %d (preWait=%d)", got, preWaitCalls.Load())
		}
		if got := postWaitVerifiedSignalCalls.Load(); got != 1 {
			t.Fatalf("expected killSidecarGroup to route exclusively through recorded signalCmdFn seam (1 call), got %d", got)
		}
	})

	t.Run("SynchronizedBarrier_WaitidSuccess_ZeroRawSignalsDuringOrAfterProcessWait", func(t *testing.T) {
		dir := t.TempDir()
		cmd := exec.Command(exe)
		cmd.Env = buildTrackedMultimodalCLIEnv(os.Environ(), withFakeGoRaceSlice([]string{
			"LINGER_TEST_SLEEP_GRANDCHILD=" + dir,
		}), exe, nil)
		process.Prepare(cmd)

		var mu sync.Mutex
		var recordedSigs []syscall.Signal
		inProcessWait := false
		var callsDuringOrAfterWait int

		enteredPostReapBarrier := make(chan struct{})
		releasePostReapBarrier := make(chan struct{})

		if startErr := startManagedCommand(cmd, nil, func(_ *exec.Cmd, tr *managedCommandTracker) {
			tr.forceRawPGIDForTest = true
			tr.rawGroupSignalFn = func(_ int, sig syscall.Signal) error {
				mu.Lock()
				recordedSigs = append(recordedSigs, sig)
				if inProcessWait {
					callsDuringOrAfterWait++
				}
				mu.Unlock()
				return nil
			}
			tr.waitRootBeforeReapFn = func(_ int) bool {
				return true
			}
			tr.processWaitFn = func(c *exec.Cmd) error {
				mu.Lock()
				inProcessWait = true
				mu.Unlock()
				// Kill and collect rootPID inside process.Wait, then pause at the
				// barrier BEFORE waitManagedCommand returns to simulate the exact
				// post-collection / pre-return window from P1-1.
				_ = process.Signal(c, syscall.SIGKILL)
				wErr := process.Wait(c)
				close(enteredPostReapBarrier)
				<-releasePostReapBarrier
				return wErr
			}
		}, process.Start); startErr != nil {
			t.Fatalf("startManagedCommand: %v", startErr)
		}
		t.Cleanup(func() {
			_ = reapManagedCommandTree(cmd)
		})

		waitDone := make(chan struct{})
		go func() {
			_ = waitManagedCommand(cmd)
			close(waitDone)
		}()

		<-enteredPostReapBarrier
		// Fire concurrent group signals at the exact barrier where rootPID has
		// already been collected by cmd.Wait() but waitManagedCommand has not returned.
		signalManagedCommandGroup(cmd, syscall.SIGTERM)
		signalManagedCommandGroup(cmd, syscall.SIGKILL)
		_ = killSidecarGroup(cmd)
		close(releasePostReapBarrier)
		<-waitDone

		// Fire again after waitManagedCommand returns.
		signalManagedCommandGroup(cmd, syscall.SIGTERM)
		signalManagedCommandGroup(cmd, syscall.SIGKILL)

		mu.Lock()
		defer mu.Unlock()
		if len(recordedSigs) != 1 || recordedSigs[0] != syscall.SIGKILL {
			t.Fatalf("expected exactly 1 pre-reap SIGKILL before process.Wait, got %v", recordedSigs)
		}
		if callsDuringOrAfterWait != 0 {
			t.Fatalf("expected 0 raw -pgid calls during or after process.Wait, got %d", callsDuringOrAfterWait)
		}
	})

	t.Run("SynchronizedBarrier_WaitidFailureFallback_ZeroRawSignalsDuringOrAfterProcessWait", func(t *testing.T) {
		dir := t.TempDir()
		cmd := exec.Command(exe)
		cmd.Env = buildTrackedMultimodalCLIEnv(os.Environ(), withFakeGoRaceSlice([]string{
			"LINGER_TEST_SLEEP_GRANDCHILD=" + dir,
		}), exe, nil)
		process.Prepare(cmd)

		var rawCalls atomic.Int32
		enteredWait := make(chan struct{})
		enteredPostCollect := make(chan struct{})
		releasePostCollect := make(chan struct{})

		if startErr := startManagedCommand(cmd, nil, func(_ *exec.Cmd, tr *managedCommandTracker) {
			tr.forceRawPGIDForTest = true
			tr.rawGroupSignalFn = func(_ int, _ syscall.Signal) error {
				rawCalls.Add(1)
				return nil
			}
			// Simulate waitid(WNOWAIT) failing with ECHILD / ENOSYS / EINVAL.
			tr.waitRootBeforeReapFn = func(_ int) bool {
				return false
			}
			tr.processWaitFn = func(c *exec.Cmd) error {
				close(enteredWait)
				wErr := process.Wait(c)
				close(enteredPostCollect)
				<-releasePostCollect
				return wErr
			}
		}, process.Start); startErr != nil {
			t.Fatalf("startManagedCommand: %v", startErr)
		}
		t.Cleanup(func() {
			_ = reapManagedCommandTree(cmd)
		})

		waitDone := make(chan struct{})
		go func() {
			_ = waitManagedCommand(cmd)
			close(waitDone)
		}()

		<-enteredWait
		// While process.Wait is actively waiting after waitid error, raw -pgid MUST
		// already be disabled, while verified cancellation via killSidecarGroup works!
		signalManagedCommandGroup(cmd, syscall.SIGTERM)
		if err := killSidecarGroup(cmd); err != nil {
			t.Fatalf("killSidecarGroup during wait: %v", err)
		}

		<-enteredPostCollect
		// After kernel collection and before waitManagedCommand returns, raw -pgid
		// MUST remain disabled.
		signalManagedCommandGroup(cmd, syscall.SIGKILL)
		close(releasePostCollect)
		<-waitDone

		signalManagedCommandGroup(cmd, syscall.SIGKILL)
		if got := rawCalls.Load(); got != 0 {
			t.Fatalf("expected 0 raw -pgid calls on waitid error fallback path, got %d", got)
		}
	})
}

func TestMultimodalProcPipeWriteHolderReaperInvariants(t *testing.T) {
	t.Parallel()

	// 1. Verify /proc/<pid>/stat parser extracts state, PPID, and monotonic StartTime
	// even when comm contains spaces and nested parentheses.
	state, ppid, startTicks, ok := parseProcStatInfo("4242 (python3 (mflux)) S 17 4242 4242 0 -1 4194304 100 0 0 0 5 2 0 0 20 0 1 0 987654321 12345 100")
	if !ok || state != "S" || ppid != 17 || startTicks != 987654321 {
		t.Fatalf("parseProcStatInfo = (%q, %d, %d, %v), want (S, 17, 987654321, true)", state, ppid, startTicks, ok)
	}
	if _, _, _, badOK := parseProcStatInfo("4242 (broken S 1 2 3"); badOK {
		t.Fatal("expected malformed /proc/<pid>/stat line without closing paren to fail")
	}

	// 2. Verify real fdinfo parser fail-closed O_CLOEXEC and O_ACCMODE rules (P1-2 & P2-7).
	fdinfoDir := t.TempDir()
	fdinfoCases := []struct {
		name  string
		body  string
		write bool
		want  bool
	}{
		{name: "wronly_no_cloexec", body: "pos:\t0\nflags:\t01\nmnt_id:\t15\n", write: true, want: true},
		{name: "rdwr_no_cloexec", body: "pos:\t0\nflags:\t02\nmnt_id:\t15\n", write: true, want: true},
		{name: "wronly_nonblock_no_cloexec", body: "pos:\t0\nflags:\t04001\nmnt_id:\t15\n", write: true, want: true},
		{name: "rdonly_no_cloexec", body: "pos:\t0\nflags:\t00\n", write: true, want: false},
		{name: "rdonly_cloexec", body: "pos:\t0\nflags:\t02000000\n", write: true, want: false},
		{name: "wronly_cloexec_preexec_sibling", body: "pos:\t0\nflags:\t02000001\n", write: true, want: false},
		{name: "rdwr_cloexec", body: "pos:\t0\nflags:\t02000002\n", write: true, want: false},
		{name: "missing_file", write: false, want: false},
		{name: "missing_flags_field", body: "pos:\t0\nmnt_id:\t15\n", write: true, want: false},
		{name: "corrupt_octal_flags", body: "pos:\t0\nflags:\tnot_octal\n", write: true, want: false},
	}
	for _, tc := range fdinfoCases {
		p := filepath.Join(fdinfoDir, tc.name)
		if tc.write {
			if err := os.WriteFile(p, []byte(tc.body), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		if got := hasNonCloexecWritableFDInfo(p); got != tc.want {
			t.Fatalf("hasNonCloexecWritableFDInfo(%s) = %v, want %v", tc.name, got, tc.want)
		}
	}

	// 3. Verify duplicated os.Pipe() write descriptors share identical (Dev, Ino) and pipe:[ino] link.
	realR, realW, err := os.Pipe()
	if err != nil {
		t.Fatalf("os.Pipe: %v", err)
	}
	dupWFD, err := syscall.Dup(int(realW.Fd()))
	if err != nil {
		_ = realR.Close()
		_ = realW.Close()
		t.Fatalf("syscall.Dup: %v", err)
	}
	dupW := os.NewFile(uintptr(dupWFD), "dup-write-pipe")
	defer func() {
		_ = realR.Close()
		_ = realW.Close()
		if dupW != nil {
			_ = dupW.Close()
		}
	}()
	wID, wLink, wOK := extractFilePipeInode(realW)
	dID, dLink, dOK := extractFilePipeInode(dupW)
	if !wOK || !dOK || wID != dID || wLink != dLink || wID.ino == 0 {
		t.Fatalf("os.Pipe write-end inode mismatch: w=(%+v,%q,%v) dupW=(%+v,%q,%v)", wID, wLink, wOK, dID, dLink, dOK)
	}
	if runtime.GOOS == "linux" {
		rID, rLink, rOK := extractFilePipeInode(realR)
		if !rOK || rID != wID || rLink != wLink {
			t.Fatalf("Linux pipefs read/write inode mismatch: r=(%+v,%q,%v) w=(%+v,%q,%v)", rID, rLink, rOK, wID, wLink, wOK)
		}
	}

	// 4. Synthetic /proc reaper test covering all 4 P1-2 exclusions alongside genuine detached writers.
	procRoot := t.TempDir()
	anchorDir := t.TempDir()
	outAnchor := filepath.Join(anchorDir, "out.pipe")
	leaseAnchor := filepath.Join(anchorDir, "lease.pipe")
	otherAnchor := filepath.Join(anchorDir, "other.pipe")
	for _, p := range []string{outAnchor, leaseAnchor, otherAnchor} {
		if writeErr := os.WriteFile(p, []byte("p"), 0o600); writeErr != nil {
			t.Fatal(writeErr)
		}
	}
	mustInode := func(path string) pipeInodeID {
		f, openErr := os.Open(path)
		if openErr != nil {
			t.Fatal(openErr)
		}
		defer func() { _ = f.Close() }()
		id, _, okID := extractFilePipeInode(f)
		if !okID {
			t.Fatalf("extractFilePipeInode(%s) failed", path)
		}
		return id
	}
	outID := mustInode(outAnchor)
	leaseID := mustInode(leaseAnchor)

	writeSyntheticProc := func(pid, ppid int, comm, procState string, startTicks uint64, fds map[string]string, fdFlagsOctal map[string]string) {
		pidDir := filepath.Join(procRoot, strconv.Itoa(pid))
		fdDir := filepath.Join(pidDir, "fd")
		pFdinfoDir := filepath.Join(pidDir, "fdinfo")
		if mkErr := os.MkdirAll(fdDir, 0o700); mkErr != nil {
			t.Fatal(mkErr)
		}
		if mkErr := os.MkdirAll(pFdinfoDir, 0o700); mkErr != nil {
			t.Fatal(mkErr)
		}
		statLine := fmt.Sprintf("%d (%s) %s %d %d %d 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 %d 0 0\n",
			pid, comm, procState, ppid, pid, pid, startTicks)
		if wErr := os.WriteFile(filepath.Join(pidDir, "stat"), []byte(statLine), 0o600); wErr != nil {
			t.Fatal(wErr)
		}
		for fdName, target := range fds {
			linkPath := filepath.Join(fdDir, fdName)
			_ = os.Remove(linkPath)
			if sErr := os.Symlink(target, linkPath); sErr != nil {
				t.Fatal(sErr)
			}
		}
		for fdName, fl := range fdFlagsOctal {
			infoBody := fmt.Sprintf("pos:\t0\nflags:\t%s\n", fl)
			if wErr := os.WriteFile(filepath.Join(pFdinfoDir, fdName), []byte(infoBody), 0o600); wErr != nil {
				t.Fatal(wErr)
			}
		}
	}

	const (
		selfPID                  = 5000
		rootStartTime            = 200
		setsidOutHolderPID       = 6101 // Genuine detached child holding stdout/stderr writer (O_CLOEXEC==0, PPID=1, Start>=200).
		setsidLeaseOnlyPID       = 6102 // Genuine detached child holding FD 3 lease writer (O_CLOEXEC==0, PPID=1, Start>=200).
		lateForkChildPID         = 6103 // Spawned mid-reap right before 6102 dies; caught by confirmation rescan.
		preExecReadOnlyPID       = 6104 // O_RDONLY fork (flags 00 / 02000000); MUST NOT be signaled.
		unrelatedHolderPID       = 6105 // Unrelated process holding different pipe; MUST NOT be signaled.
		preExecSiblingWriterPID  = 6201 // (a) Concurrent pre-exec sibling (PPID==selfPID, O_CLOEXEC writer 02000001); MUST NOT be signaled.
		nonSelfCloexecWriterPID  = 6202 // (b) Inherited O_CLOEXEC writer with non-selfPID PPID (PPID=1, 02000001); MUST NOT be signaled.
		missingFDInfoWriterPID   = 6203 // Fail-closed missing fdinfo writer; MUST NOT be signaled.
		preLaunchStartTimeWriter = 6204 // (d) Pre-launch StartTime (150 < rootStartTime 200) writer; MUST NOT be signaled.
		directChildNonCloexecPID = 6205 // Direct child of daemon (PPID==selfPID) even without O_CLOEXEC; MUST NOT be signaled.
	)

	writeSyntheticProc(selfPID, 1, "daemon", "S", 100, map[string]string{"1": outAnchor, "3": leaseAnchor}, nil)
	writeSyntheticProc(setsidOutHolderPID, 1, "setsid-out", "S", 201, map[string]string{"1": outAnchor, "2": outAnchor}, map[string]string{"1": "01", "2": "01"})
	writeSyntheticProc(setsidLeaseOnlyPID, 1, "setsid-lease", "S", 202, map[string]string{"3": leaseAnchor}, map[string]string{"3": "01"})
	writeSyntheticProc(preExecReadOnlyPID, 1, "ro-fork", "S", 204, map[string]string{"8": outAnchor, "9": leaseAnchor}, map[string]string{"8": "00", "9": "02000000"})
	writeSyntheticProc(unrelatedHolderPID, 1, "unrelated", "S", 205, map[string]string{"1": otherAnchor}, map[string]string{"1": "01"})
	writeSyntheticProc(preExecSiblingWriterPID, selfPID, "sibling-fork", "S", 206, map[string]string{"11": outAnchor, "12": leaseAnchor}, map[string]string{"11": "02000001", "12": "02000001"})
	writeSyntheticProc(nonSelfCloexecWriterPID, 1, "double-fork-cloexec", "S", 207, map[string]string{"11": outAnchor}, map[string]string{"11": "02000001"})
	writeSyntheticProc(missingFDInfoWriterPID, 1, "no-fdinfo", "S", 208, map[string]string{"3": leaseAnchor}, nil)
	writeSyntheticProc(preLaunchStartTimeWriter, 1, "older-proc", "S", 150, map[string]string{"3": leaseAnchor}, map[string]string{"3": "01"})
	writeSyntheticProc(directChildNonCloexecPID, selfPID, "direct-child", "S", 209, map[string]string{"3": leaseAnchor}, map[string]string{"3": "01"})

	var mu sync.Mutex
	var killedPIDs []int
	spawnedLateChild := false

	rep := reapProcPipeWriteHolders(procPipeReapOps{
		procRoot:      procRoot,
		selfPID:       selfPID,
		ownUID:        uint32(os.Getuid()),
		rootStartTime: rootStartTime,
		outPipe:       outID,
		leasePipe:     leaseID,
		signalKill: func(pid int, startTicks uint64, verifyLiveHolder func() bool) verifiedSignalOutcome {
			if !verifyLiveHolder() {
				return signalOutcomeGone
			}
			mu.Lock()
			killedPIDs = append(killedPIDs, pid)
			shouldSpawnLate := pid == setsidLeaseOnlyPID && !spawnedLateChild
			if shouldSpawnLate {
				spawnedLateChild = true
			}
			mu.Unlock()

			if shouldSpawnLate {
				writeSyntheticProc(lateForkChildPID, 1, "late-setsid", "S", 203, map[string]string{"3": leaseAnchor}, map[string]string{"3": "01"})
			}

			pidDir := filepath.Join(procRoot, strconv.Itoa(pid))
			_ = os.RemoveAll(filepath.Join(pidDir, "fd"))
			zombieStat := fmt.Sprintf("%d (z) Z 1 %d %d 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 %d 0 0\n", pid, pid, pid, startTicks)
			_ = os.WriteFile(filepath.Join(pidDir, "stat"), []byte(zombieStat), 0o600)
			time.AfterFunc(12*time.Millisecond, func() {
				_ = os.RemoveAll(pidDir)
			})
			return signalOutcomeSent
		},
	}, time.Now().Add(time.Second))

	if rep.status != managedReapClean {
		t.Fatalf("expected clean reap report, got %+v", rep)
	}
	for _, mustKill := range []int{setsidOutHolderPID, setsidLeaseOnlyPID, lateForkChildPID} {
		if !slices.Contains(rep.signaledPIDs, mustKill) {
			t.Fatalf("expected PID %d to be reaped, got signaledPIDs=%v", mustKill, rep.signaledPIDs)
		}
		if _, statErr := os.Stat(filepath.Join(procRoot, strconv.Itoa(mustKill))); !os.IsNotExist(statErr) {
			t.Fatalf("expected reaper to wait until zombie PID %d left /proc, stat err=%v", mustKill, statErr)
		}
	}
	excluded := []int{
		selfPID,
		preExecReadOnlyPID,
		unrelatedHolderPID,
		preExecSiblingWriterPID,
		nonSelfCloexecWriterPID,
		missingFDInfoWriterPID,
		preLaunchStartTimeWriter,
		directChildNonCloexecPID,
	}
	mu.Lock()
	defer mu.Unlock()
	for _, mustPreserve := range excluded {
		if slices.Contains(rep.signaledPIDs, mustPreserve) || slices.Contains(killedPIDs, mustPreserve) {
			t.Fatalf("excluded non-descendant PID %d was falsely signaled (signaled=%v callbacks=%v)", mustPreserve, rep.signaledPIDs, killedPIDs)
		}
	}
}

func TestMultimodalPidfdVerifiedSignalNoNumericFallback(t *testing.T) {
	t.Parallel()

	// P1-3: pidfd_open failures (ENOSYS, EOPNOTSUPP, EPERM) must NEVER execute a
	// raw numeric syscall.Kill fallback; they must fail closed as signalOutcomeUnconfirmed
	// when a verified live holder remains, or signalOutcomeGone when absent.
	for _, openErr := range []error{syscall.ENOSYS, syscall.EOPNOTSUPP, syscall.EPERM} {
		sendCalls := 0
		got := signalPidfdVerifiedWith(
			4321,
			syscall.SIGKILL,
			func() bool { return true },
			func(_ int) (int, error) { return -1, openErr },
			func(_ int, _ syscall.Signal) error {
				sendCalls++
				return nil
			},
			func(_ int) error { return nil },
		)
		if got != signalOutcomeUnconfirmed || sendCalls != 0 {
			t.Fatalf("openErr=%v with live holder: got=%v sendCalls=%d, want (signalOutcomeUnconfirmed, 0)", openErr, got, sendCalls)
		}

		// If post-error verification cannot re-confirm the live pipe descriptor,
		// report signalOutcomeInconclusive (sending zero signals) rather than
		// signalOutcomeGone so callers verify exit independently via /proc stat.
		gotInconclusive := signalPidfdVerifiedWith(
			4321,
			syscall.SIGKILL,
			func() bool { return false },
			func(_ int) (int, error) { return -1, openErr },
			func(_ int, _ syscall.Signal) error { return nil },
			func(_ int) error { return nil },
		)
		if gotInconclusive != signalOutcomeInconclusive {
			t.Fatalf("openErr=%v with failed recheck: got=%v, want signalOutcomeInconclusive", openErr, gotInconclusive)
		}
	}

	// ESRCH on pidfd_open means process already vanished.
	if got := signalPidfdVerifiedWith(
		4321,
		syscall.SIGKILL,
		func() bool { return true },
		func(_ int) (int, error) { return -1, syscall.ESRCH },
		func(_ int, _ syscall.Signal) error { return nil },
		func(_ int) error { return nil },
	); got != signalOutcomeGone {
		t.Fatalf("ESRCH on open: got=%v, want signalOutcomeGone", got)
	}

	// Successful pidfd_open must re-verify identity AFTER pinning pidfd, close
	// pidfd cleanly, and never send if post-open verification fails.
	closedFDs := 0
	sentSigs := 0
	if got := signalPidfdVerifiedWith(
		4321,
		syscall.SIGKILL,
		func() bool { return false },
		func(_ int) (int, error) { return 77, nil },
		func(_ int, _ syscall.Signal) error {
			sentSigs++
			return nil
		},
		func(fd int) error {
			if fd == 77 {
				closedFDs++
			}
			return nil
		},
	); got != signalOutcomeInconclusive || sentSigs != 0 || closedFDs != 1 {
		t.Fatalf("post-open verify fail: got=%v sent=%d closed=%d, want (Inconclusive, 0, 1)", got, sentSigs, closedFDs)
	}

	// Successful pidfd_open + verify + probe + send returns signalOutcomeSent,
	// and EPERM on pidfd_send_signal fails closed as signalOutcomeUnconfirmed.
	if got := signalPidfdVerifiedWith(
		4321,
		syscall.SIGKILL,
		func() bool { return true },
		func(_ int) (int, error) { return 88, nil },
		func(_ int, _ syscall.Signal) error { return syscall.EPERM },
		func(_ int) error { return nil },
	); got != signalOutcomeUnconfirmed {
		t.Fatalf("EPERM on pidfd_send_signal: got=%v, want signalOutcomeUnconfirmed", got)
	}

	var delivered []syscall.Signal
	closed89 := false
	if got := signalPidfdVerifiedWith(
		4321,
		syscall.SIGKILL,
		func() bool { return true },
		func(_ int) (int, error) { return 89, nil },
		func(_ int, s syscall.Signal) error {
			delivered = append(delivered, s)
			return nil
		},
		func(fd int) error {
			closed89 = (fd == 89)
			return nil
		},
	); got != signalOutcomeSent || !closed89 || !slices.Equal(delivered, []syscall.Signal{0, syscall.SIGKILL}) {
		t.Fatalf("valid pidfd delivery: got=%v closed=%v delivered=%v", got, closed89, delivered)
	}

	if runtime.GOOS != "linux" {
		if got := signalPlatformVerifiedPID(os.Getpid(), 0, func() bool { return true }); got != signalOutcomeUnconfirmed {
			t.Fatalf("non-Linux signalPlatformVerifiedPID = %v, want signalOutcomeUnconfirmed", got)
		}
	}
}
