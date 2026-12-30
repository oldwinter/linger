//go:build !windows

package multimodal

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"sync"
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
	dir := t.TempDir()
	grandchildFile := filepath.Join(dir, "pgid_grandchild.pid")
	holdFile := filepath.Join(dir, "hold.lock")
	if err := os.WriteFile(holdFile, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(holdFile) })

	outputBuf := newBoundedOutputBuffer(maxCapturedCLIOutputBytes)
	cmd := exec.Command(exe)
	cmd.Env = buildTrackedMultimodalCLIEnv(os.Environ(), withFakeGoRaceSlice([]string{
		"LINGER_TEST_MFLUX_HELPER=1",
		"LINGER_TEST_SLEEP_MS=4000",
		"LINGER_TEST_SPAWN_GRANDCHILD_FILE=" + grandchildFile,
	}), exe, nil)
	cmd.WaitDelay = defaultMultimodalPipeWaitDelay
	cmd.Stdout = outputBuf
	cmd.Stderr = outputBuf
	process.Prepare(cmd)

	tracker := prepareManagedCommandTracker(cmd)
	startErr := process.Start(cmd)
	afterStartManagedCommandTracker(cmd, tracker, outputBuf, startErr)
	if startErr != nil {
		t.Fatalf("process.Start: %v", startErr)
	}

	grandchildPID := waitForHardeningPIDFile(t, grandchildFile, 4*time.Second)
	if !processAlive(grandchildPID) {
		t.Fatalf("expected env-stripped same-PGID grandchild %d to be alive before group kill", grandchildPID)
	}

	// Pre-reap PGID kill must terminate env-stripped same-PGID grandchildren even
	// when LINGERX_MANAGED=1 enables launch-scoped group protection.
	signalManagedCommandGroup(cmd, syscall.SIGKILL)
	_ = waitManagedCommand(cmd)

	tracker.mu.Lock()
	latched := tracker.rootReaped
	savedPGID := tracker.pgid
	// Point pgid at our own process group to prove post-reap latch prevents any
	// raw -pgid signal delivery once cmd.Wait() has reaped rootPID.
	tracker.pgid = syscall.Getpgrp()
	tracker.mu.Unlock()
	if !latched || savedPGID <= 1 {
		t.Fatalf("expected rootReaped=true and valid pgid after waitManagedCommand, got latched=%v pgid=%d", latched, savedPGID)
	}

	// Must be a strict no-op because rootReaped is latched.
	signalManagedCommandGroup(cmd, syscall.SIGUSR1)

	tracker.mu.Lock()
	tracker.pgid = savedPGID
	tracker.mu.Unlock()
	reapManagedCommandTree(cmd)

	if _, stillPresent := managedLaunchTrackers.Load(cmd); stillPresent {
		t.Fatal("expected releaseManagedCommandTracker to delete cmd from managedLaunchTrackers")
	}
	assertGrandchildReaped(t, grandchildPID, 2*time.Second)
}

func TestMultimodalProcPipeWriteHolderReaperInvariants(t *testing.T) {
	t.Parallel()

	// 1. Verify /proc/<pid>/stat parser handles spaces and nested parentheses in comm.
	state, tok, ok := parseProcStatStateAndStart("4242 (python3 (mflux)) S 1 4242 4242 0 -1 4194304 100 0 0 0 5 2 0 0 20 0 1 0 987654321 12345 100 18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0")
	if !ok || state != "S" || tok != "987654321" {
		t.Fatalf("parseProcStatStateAndStart = (%q, %q, %v), want (S, 987654321, true)", state, tok, ok)
	}
	if _, _, badOK := parseProcStatStateAndStart("4242 (broken S 1 2 3"); badOK {
		t.Fatal("expected malformed /proc/<pid>/stat line without closing paren to fail")
	}

	// 2. Build a synthetic /proc tree backed by real anonymous pipe targets.
	procRoot := t.TempDir()
	outR, outW, err := os.Pipe()
	if err != nil {
		t.Fatalf("os.Pipe out: %v", err)
	}
	defer func() {
		_ = outR.Close()
		_ = outW.Close()
	}()
	leaseR, leaseW, err := os.Pipe()
	if err != nil {
		t.Fatalf("os.Pipe lease: %v", err)
	}
	defer func() {
		_ = leaseR.Close()
		_ = leaseW.Close()
	}()
	otherR, otherW, err := os.Pipe()
	if err != nil {
		t.Fatalf("os.Pipe other: %v", err)
	}
	defer func() {
		_ = otherR.Close()
		_ = otherW.Close()
	}()

	// Create filesystem anchor files sharing exact (Dev, Ino) via temp files so
	// symlinks inside synthetic procRoot resolve deterministically on all Unix OSes.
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

	writeSyntheticProc := func(pid int, comm, procState, startTok string, fds map[string]string, fdFlagsOctal map[string]string) {
		pidDir := filepath.Join(procRoot, strconv.Itoa(pid))
		fdDir := filepath.Join(pidDir, "fd")
		fdinfoDir := filepath.Join(pidDir, "fdinfo")
		if mkErr := os.MkdirAll(fdDir, 0o700); mkErr != nil {
			t.Fatal(mkErr)
		}
		if mkErr := os.MkdirAll(fdinfoDir, 0o700); mkErr != nil {
			t.Fatal(mkErr)
		}
		statLine := fmt.Sprintf("%d (%s) %s 1 %d %d 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 %s 0 0\n",
			pid, comm, procState, pid, pid, startTok)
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
			if wErr := os.WriteFile(filepath.Join(fdinfoDir, fdName), []byte(infoBody), 0o600); wErr != nil {
				t.Fatal(wErr)
			}
		}
	}

	const (
		selfPID            = 5000
		setsidOutHolderPID = 6101 // Detached setsid child holding stdout/stderr write pipe (Mechanism B).
		setsidLeaseOnlyPID = 6102 // Detached setsid child that closed stdio but still holds FD 3 lease pipe.
		lateForkChildPID   = 6103 // Spawned mid-reap right before 6102 dies; must be caught by confirmation rescan.
		preExecReadOnlyPID = 6104 // Pre-exec fork holding O_RDONLY pipe read end (flags 02000000); MUST NOT be signaled.
		unrelatedHolderPID = 6105 // Same-UID unrelated process holding different pipe; MUST NOT be signaled.
	)

	writeSyntheticProc(selfPID, "daemon", "S", "100", map[string]string{"1": outAnchor, "3": leaseAnchor}, nil)
	writeSyntheticProc(setsidOutHolderPID, "setsid-out", "S", "201", map[string]string{"1": outAnchor, "2": outAnchor}, map[string]string{"1": "01", "2": "01"})
	writeSyntheticProc(setsidLeaseOnlyPID, "setsid-lease", "S", "202", map[string]string{"3": leaseAnchor}, map[string]string{"3": "01"})
	writeSyntheticProc(preExecReadOnlyPID, "daemon-fork", "S", "204", map[string]string{"9": outAnchor, "10": leaseAnchor}, map[string]string{"9": "02000000", "10": "02000000"})
	writeSyntheticProc(unrelatedHolderPID, "unrelated", "S", "205", map[string]string{"1": otherAnchor}, map[string]string{"1": "01"})

	var mu sync.Mutex
	var killedPIDs []int
	spawnedLateChild := false

	gotOrder := reapProcPipeWriteHolders(procPipeReapOps{
		procRoot:  procRoot,
		selfPID:   selfPID,
		ownUID:    uint32(os.Getuid()),
		outPipe:   outID,
		leasePipe: leaseID,
		signalKill: func(pid int, startToken string, verifyLiveHolder func() bool) bool {
			if !verifyLiveHolder() {
				return false
			}
			mu.Lock()
			killedPIDs = append(killedPIDs, pid)
			shouldSpawnLate := pid == setsidLeaseOnlyPID && !spawnedLateChild
			if shouldSpawnLate {
				spawnedLateChild = true
			}
			mu.Unlock()

			if shouldSpawnLate {
				writeSyntheticProc(lateForkChildPID, "late-setsid", "S", "203", map[string]string{"3": leaseAnchor}, map[string]string{"3": "01"})
			}

			// Simulate Linux kernel transition: running ("S") -> zombie ("Z") -> reaped by PID 1 (removed from /proc).
			pidDir := filepath.Join(procRoot, strconv.Itoa(pid))
			_ = os.RemoveAll(filepath.Join(pidDir, "fd"))
			zombieStat := fmt.Sprintf("%d (z) Z 1 %d %d 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 %s 0 0\n", pid, pid, pid, startToken)
			_ = os.WriteFile(filepath.Join(pidDir, "stat"), []byte(zombieStat), 0o600)
			time.AfterFunc(12*time.Millisecond, func() {
				_ = os.RemoveAll(pidDir)
			})
			return true
		},
	}, time.Second)

	for _, mustKill := range []int{setsidOutHolderPID, setsidLeaseOnlyPID, lateForkChildPID} {
		if !slices.Contains(gotOrder, mustKill) {
			t.Fatalf("expected PID %d to be reaped, got signaledOrder=%v", mustKill, gotOrder)
		}
		if _, err := os.Stat(filepath.Join(procRoot, strconv.Itoa(mustKill))); !os.IsNotExist(err) {
			t.Fatalf("expected reaper to wait until zombie PID %d was reaped from /proc, stat err=%v", mustKill, err)
		}
	}
	for _, mustPreserve := range []int{selfPID, preExecReadOnlyPID, unrelatedHolderPID} {
		if slices.Contains(gotOrder, mustPreserve) {
			t.Fatalf("protected/unrelated PID %d was falsely signaled: %v", mustPreserve, gotOrder)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	for _, k := range killedPIDs {
		if k == selfPID || k == preExecReadOnlyPID || k == unrelatedHolderPID {
			t.Fatalf("unexpected signalKill call for PID %d (all=%v)", k, killedPIDs)
		}
	}
}
