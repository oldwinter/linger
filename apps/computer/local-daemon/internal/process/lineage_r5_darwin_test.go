//go:build darwin

package process

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// TestR5P1_1_DarwinDelayedDoubleForkWhileRootStaysAliveReportsObservationGap
// reproduces Codex R5 P1-1 live on Darwin: a 60ms watcher delay lets the root
// stay alive while reaping an intermediate child that spawned `setsid /bin/sleep`.
// Run MUST return ErrCleanupUnconfirmed instead of silently returning nil.
func TestR5P1_1_DarwinDelayedDoubleForkWhileRootStaysAliveReportsObservationGap(t *testing.T) {
	pythonBin, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not found")
	}

	var activeReapedFile atomic.Pointer[string]
	delayHook := func() {
		start := time.Now()
		if ptr := activeReapedFile.Load(); ptr != nil && *ptr != "" {
			deadline := start.Add(1500 * time.Millisecond)
			for time.Now().Before(deadline) {
				if _, statErr := os.Stat(*ptr); statErr == nil {
					break
				}
				time.Sleep(5 * time.Millisecond)
			}
		}
		if rem := 60*time.Millisecond - time.Since(start); rem > 0 {
			time.Sleep(rem)
		}
	}
	sharedDarwinWatcher.onBeforeHandleEvents.Store(&delayHook)
	t.Cleanup(func() {
		activeReapedFile.Store(nil)
		sharedDarwinWatcher.onBeforeHandleEvents.Store(nil)
	})

	script := `
import os, sys, time
pid_file = sys.argv[1]
reaped_file = sys.argv[2]
pid = os.fork()
if pid == 0:
    # Intermediate child spawns setsid /bin/sleep and exits immediately.
    gp = os.fork()
    if gp == 0:
        os.setsid()
        devnull = os.open(os.devnull, os.O_RDWR)
        os.dup2(devnull, 0)
        os.dup2(devnull, 1)
        os.dup2(devnull, 2)
        os.close(devnull)
        os.execv("/bin/sleep", ["/bin/sleep", "30"])
    with open(pid_file, "w") as f:
        f.write(str(gp))
    os._exit(0)
# Root reaps intermediate child while staying alive across the watcher delay.
os.waitpid(pid, 0)
with open(reaped_file, "w") as f:
    f.write("reaped")
time.sleep(0.15)
`

	for trial := range 3 {
		dir := t.TempDir()
		pidFile := filepath.Join(dir, "escaped.pid")
		reapedFile := filepath.Join(dir, "reaped")
		activeReapedFile.Store(&reapedFile)
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		cmd := exec.CommandContext(ctx, pythonBin, "-c", script, pidFile, reapedFile)
		env := InjectLineageEnv(map[string]string{"PATH": os.Getenv("PATH")}, LineageTags{
			OperationID: "op-r5-p1-1-darwin-" + strconv.Itoa(trial),
		})
		cmd.Env = r4EnvSlice(env)

		runErr := Run(ctx, cmd, 250*time.Millisecond)
		activeReapedFile.Store(nil)
		cancel()

		if raw, rerr := os.ReadFile(pidFile); rerr == nil {
			if pid, perr := strconv.Atoi(strings.TrimSpace(string(raw))); perr == nil && pid > 1 {
				tok := r4TrackCleanupPID(t, pid)
				if tok != "" && verifyProcessIdentity(pid, tok) {
					_ = syscall.Kill(pid, syscall.SIGKILL)
				}
			}
		}

		if !errors.Is(runErr, ErrCleanupUnconfirmed) {
			t.Fatalf("trial %d: Run returned %v, want ErrCleanupUnconfirmed on delayed double-fork gap", trial, runErr)
		}
	}
}

// TestR5P1_2_DarwinBarrierConcurrentWaitersNeverStrandAndLoopExitUnblocksAll
// reproduces Codex R5 P1-2: concurrent EVFILT_USER barrier waiters overlapping
// with event drain must ALL be released (0 stranded), and if the kqueue loop
// ever exits, all pending and future barrier waiters must unblock immediately
// with an observation gap recorded.
func TestR5P1_2_DarwinBarrierConcurrentWaitersNeverStrandAndLoopExitUnblocksAll(t *testing.T) {
	w := newDarwinKqueueWatcher()
	w.mu.Lock()
	ok := w.ensureStartedLocked()
	loopDone := w.loopDone
	w.mu.Unlock()
	if !ok {
		t.Fatal("failed to start isolated darwin kqueue watcher")
	}
	var closeKQOnce sync.Once
	closeKQOnly := func() {
		closeKQOnce.Do(func() {
			w.mu.Lock()
			kq := w.kq
			w.kq = -1
			w.mu.Unlock()
			if kq >= 0 {
				_ = unix.Close(kq)
			}
		})
	}
	t.Cleanup(func() {
		closeKQOnly()
		if loopDone != nil {
			<-loopDone
		}
	})

	// Inject a small delay inside handleEvents so concurrent callers overlap
	// while the loop is mid-drain (the exact race that stranded 10/12 callers).
	slowHook := func() {
		time.Sleep(15 * time.Millisecond)
	}
	w.onBeforeHandleEvents.Store(&slowHook)

	const numWaiters = 24
	guard := newLaunchGuardState()
	done := make(chan int, numWaiters)
	var wg sync.WaitGroup
	for i := range numWaiters {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			// Stagger slightly so callers arrive before, during, and after drain.
			time.Sleep(time.Duration(idx%6) * 4 * time.Millisecond)
			w.syncBarrier(guard)
			done <- idx
		}(i)
	}

	allDone := make(chan struct{})
	go func() {
		wg.Wait()
		close(allDone)
	}()

	select {
	case <-allDone:
	case <-time.After(3 * time.Second):
		t.Fatalf("barrier stranded callers: only %d/%d completed", len(done), numWaiters)
	}
	if guard.hasObservationGap() {
		t.Fatal("unexpected observation gap while watcher loop was healthy")
	}

	// Verify loop exit unblocks all pending waiters and future callers with a gap.
	holdCh := make(chan struct{})
	inHook := make(chan struct{})
	var hookOnce sync.Once
	holdHook := func() {
		hookOnce.Do(func() {
			close(inHook)
			<-holdCh
		})
	}
	w.onBeforeHandleEvents.Store(&holdHook)

	pendingGuard := newLaunchGuardState()
	var pendingWG sync.WaitGroup
	for range 8 {
		pendingWG.Add(1)
		go func() {
			defer pendingWG.Done()
			w.syncBarrier(pendingGuard)
		}()
	}

	select {
	case <-inHook:
	case <-time.After(2 * time.Second):
		t.Fatal("watcher loop did not reach handleEvents")
	}

	// Force kqueue loop exit by closing kq once, then release the hook and
	// wait for loopDone so no reused FD can ever be double-closed.
	closeKQOnly()
	close(holdCh)
	if loopDone != nil {
		<-loopDone
	}

	pendingDone := make(chan struct{})
	go func() {
		pendingWG.Wait()
		close(pendingDone)
	}()
	select {
	case <-pendingDone:
	case <-time.After(2 * time.Second):
		t.Fatal("pending barrier waiters remained blocked after kqueue loop exited")
	}
	if !pendingGuard.hasObservationGap() {
		t.Fatal("pending barrier waiter did not record observation gap on loop exit")
	}

	// Future barrier callers after loop exit must also return immediately with a gap.
	futureGuard := newLaunchGuardState()
	futureDone := make(chan struct{})
	go func() {
		w.syncBarrier(futureGuard)
		close(futureDone)
	}()
	select {
	case <-futureDone:
	case <-time.After(time.Second):
		t.Fatal("future barrier waiter blocked after kqueue loop exited")
	}
	if !futureGuard.hasObservationGap() {
		t.Fatal("future barrier waiter did not record observation gap after loop exit")
	}
}

// TestR5P2_1_DarwinDelayedCommitOfSIGTERMReplacementNeverEscapesNil reproduces
// Codex R5 P2-1 live on Darwin: injecting a 900ms delay before committing a
// SIGTERM-spawned replacement child must NEVER allow Run to return nil while
// the replacement survives.
func TestR5P2_1_DarwinDelayedCommitOfSIGTERMReplacementNeverEscapesNil(t *testing.T) {
	pythonBin, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not found")
	}

	// Root spawns a separate-session helper (setsid) that traps SIGTERM, spawns
	// a detached /bin/sleep 30 replacement (writing its PID), pauses 50ms so
	// kqueue observes NOTE_FORK before helper exits, and exits. Root exits once
	// helper signals readiness so reaping happens during Run's teardown phase.
	helperScript := `
import os, signal, sys, time
ready_file, term_file, repl_file = sys.argv[1], sys.argv[2], sys.argv[3]

def on_term(signum, frame):
    with open(term_file, "w") as f:
        f.write("1")
    rp = os.fork()
    if rp == 0:
        os.setsid()
        devnull = os.open(os.devnull, os.O_RDWR)
        os.dup2(devnull, 0)
        os.dup2(devnull, 1)
        os.dup2(devnull, 2)
        os.close(devnull)
        os.execv("/bin/sleep", ["/bin/sleep", "30"])
    with open(repl_file, "w") as f:
        f.write(str(rp))
    time.sleep(0.05)
    os._exit(0)

signal.signal(signal.SIGTERM, on_term)
with open(ready_file, "w") as f:
    f.write(str(os.getpid()))
while True:
    time.sleep(1)
`
	rootScript := `
import os, sys, time
py, helper_path, ready_file, term_file, repl_file = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
hp = os.fork()
if hp == 0:
    os.setsid()
    devnull = os.open(os.devnull, os.O_RDWR)
    os.dup2(devnull, 0)
    os.dup2(devnull, 1)
    os.dup2(devnull, 2)
    os.close(devnull)
    os.execv(py, [py, helper_path, ready_file, term_file, repl_file])
deadline = time.time() + 5.0
while time.time() < deadline and not os.path.exists(ready_file):
    time.sleep(0.01)
time.sleep(0.05)
`

	readReplPID := func(t *testing.T, replFile string) int {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			if raw, rerr := os.ReadFile(replFile); rerr == nil {
				if pid, perr := strconv.Atoi(strings.TrimSpace(string(raw))); perr == nil && pid > 1 {
					return pid
				}
			}
			time.Sleep(15 * time.Millisecond)
		}
		t.Fatalf("replacement pid file %s was never written", replFile)
		return 0
	}

	waitPIDGone := func(t *testing.T, pid int, tok string, timeout time.Duration) {
		t.Helper()
		deadline := time.Now().Add(timeout)
		for time.Now().Before(deadline) {
			if tok != "" {
				if probeProcessIdentity(pid, tok) == ProbeExited {
					return
				}
			} else if errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatalf("replacement child pid=%d survived beyond %v", pid, timeout)
	}

	t.Run("default_budget_waits_and_reaps_delayed_replacement", func(t *testing.T) {
		dir := t.TempDir()
		helperPath := filepath.Join(dir, "helper.py")
		if err := os.WriteFile(helperPath, []byte(helperScript), 0o700); err != nil {
			t.Fatal(err)
		}
		readyFile := filepath.Join(dir, "ready.pid")
		termFile := filepath.Join(dir, "term.flag")
		replFile := filepath.Join(dir, "repl.pid")

		const opID = "op-r5-p2-1-default"
		var delayed atomic.Bool
		hook := func(wl *darwinWatchedLaunch) {
			if wl == nil || wl.tags.OperationID != opID {
				return
			}
			// Delay specifically on the replacement commit (termFile is written
			// inside on_term strictly before os.fork()).
			if _, statErr := os.Stat(termFile); statErr == nil {
				if delayed.CompareAndSwap(false, true) {
					time.Sleep(900 * time.Millisecond)
				}
			}
		}
		sharedDarwinWatcher.onBeforeCommit.Store(&hook)
		t.Cleanup(func() {
			sharedDarwinWatcher.onBeforeCommit.Store(nil)
		})

		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, pythonBin, "-c", rootScript, pythonBin, helperPath, readyFile, termFile, replFile)
		cmd.Env = r4EnvSlice(InjectLineageEnv(map[string]string{"PATH": os.Getenv("PATH")}, LineageTags{OperationID: opID}))

		if err := Run(ctx, cmd, 250*time.Millisecond); err != nil {
			t.Fatalf("Run returned %v, want nil after reaping delayed replacement", err)
		}
		if !delayed.Load() {
			t.Fatal("expected 900ms commit delay hook to fire on replacement child")
		}
		replPID := readReplPID(t, replFile)
		tok := r4TrackCleanupPID(t, replPID)
		waitPIDGone(t, replPID, tok, 1500*time.Millisecond)
	})

	t.Run("short_budget_returns_unconfirmed_and_background_reaps", func(t *testing.T) {
		dir := t.TempDir()
		helperPath := filepath.Join(dir, "helper.py")
		if err := os.WriteFile(helperPath, []byte(helperScript), 0o700); err != nil {
			t.Fatal(err)
		}
		readyFile := filepath.Join(dir, "ready.pid")
		termFile := filepath.Join(dir, "term.flag")
		replFile := filepath.Join(dir, "repl.pid")

		const opID = "op-r5-p2-1-short"
		var delayed atomic.Bool
		hook := func(wl *darwinWatchedLaunch) {
			if wl == nil || wl.tags.OperationID != opID {
				return
			}
			if _, statErr := os.Stat(termFile); statErr == nil {
				if delayed.CompareAndSwap(false, true) {
					time.Sleep(900 * time.Millisecond)
				}
			}
		}
		sharedDarwinWatcher.onBeforeCommit.Store(&hook)
		t.Cleanup(func() {
			sharedDarwinWatcher.onBeforeCommit.Store(nil)
		})

		// Context deadline expires while the 900ms commit delay is still in flight.
		ctx, cancel := context.WithTimeout(t.Context(), 550*time.Millisecond)
		defer cancel()
		cmd := exec.CommandContext(ctx, pythonBin, "-c", rootScript, pythonBin, helperPath, readyFile, termFile, replFile)
		cmd.Env = r4EnvSlice(InjectLineageEnv(map[string]string{"PATH": os.Getenv("PATH")}, LineageTags{OperationID: opID}))

		runErr := Run(ctx, cmd, 200*time.Millisecond)
		if !delayed.Load() {
			t.Fatal("expected 900ms commit delay hook to fire on replacement child")
		}
		if !errors.Is(runErr, ErrCleanupUnconfirmed) {
			t.Fatalf("Run with expired budget during delayed replacement commit = %v, want ErrCleanupUnconfirmed", runErr)
		}
		replPID := readReplPID(t, replFile)
		tok := r4TrackCleanupPID(t, replPID)
		// Background reaper retains ownership and finishes reaping the replacement.
		waitPIDGone(t, replPID, tok, 5*time.Second)
	})
}

// TestR5P2_2_DarwinOldUnregisterPreservesNewLeaseKqueueWatch reproduces Codex
// R5 P2-2: when an older lease token whose historical watchedTokens contains a
// recycled PID calls unregister(), the newer active lease's real kqueue
// EVFILT_PROC registration for that PID must stay intact (EV_ENABLE succeeds).
func TestR5P2_2_DarwinOldUnregisterPreservesNewLeaseKqueueWatch(t *testing.T) {
	w := newDarwinKqueueWatcher()
	w.mu.Lock()
	ok := w.ensureStartedLocked()
	loopDone := w.loopDone
	w.mu.Unlock()
	if !ok {
		t.Fatal("failed to start isolated darwin kqueue watcher")
	}
	var closeKQOnce sync.Once
	t.Cleanup(func() {
		closeKQOnce.Do(func() {
			w.mu.Lock()
			kq := w.kq
			w.kq = -1
			w.mu.Unlock()
			if kq >= 0 {
				_ = unix.Close(kq)
			}
			if loopDone != nil {
				<-loopDone
			}
		})
	})

	cmdNew := exec.Command("/bin/sleep", "30")
	if err := cmdNew.Start(); err != nil {
		t.Fatalf("start sleep: %v", err)
	}
	pid := cmdNew.Process.Pid
	t.Cleanup(func() {
		_ = cmdNew.Process.Kill()
		_ = cmdNew.Wait()
	})

	newTok := lookupOwnedRootStartTokenPlatform(pid)
	if newTok == "" {
		t.Fatalf("failed to capture birth token for pid %d", pid)
	}

	oldLease := &ownership{launchID: "launch-old"}
	newLease := &ownership{launchID: "launch-new"}

	// Register old synthetic lease first (lower watchToken), then overwrite with
	// new real lease watching the live pid in kqueue.
	w.mu.Lock()
	w.nextWatchToken++
	oldToken := w.nextWatchToken
	oldWL := &darwinWatchedLaunch{
		watchToken:    oldToken,
		lease:         oldLease,
		rootPID:       pid,
		rootToken:     "1600000000.000000",
		tags:          LineageTags{OperationID: "op-old", LaunchID: "launch-old"},
		guard:         newLaunchGuardState(),
		watchedTokens: map[int]string{pid: "1600000000.000000"},
		watchedInfo:   make(map[int]lineageProcessInfo),
		entries:       make(map[int]*darwinWatchedPID),
	}
	w.launches[oldLease] = oldWL

	w.nextWatchToken++
	newToken := w.nextWatchToken
	newWL := &darwinWatchedLaunch{
		watchToken:    newToken,
		lease:         newLease,
		rootPID:       pid,
		rootToken:     newTok,
		tags:          LineageTags{OperationID: "op-new", LaunchID: "launch-new"},
		guard:         newLaunchGuardState(),
		watchedTokens: make(map[int]string),
		watchedInfo:   make(map[int]lineageProcessInfo),
		entries:       make(map[int]*darwinWatchedPID),
	}
	w.launches[newLease] = newWL
	info, _ := inspectDarwinBasicProc(pid, false)
	ru, ruOK, _ := darwinProcRusage(pid)
	if err := w.addWatchLocked(newWL, pid, newTok, info, 0, "", ru, ruOK); err != nil {
		w.mu.Unlock()
		t.Fatalf("addWatchLocked(newWL, %d): %v", pid, err)
	}
	w.mu.Unlock()

	// Unregister the OLD lease; it must NOT delete the new lease's kqueue filter.
	w.unregister(oldLease)

	w.mu.Lock()
	owner := w.byPID[pid]
	kq := w.kq
	w.mu.Unlock()
	if owner == nil || owner.wl != newWL {
		t.Fatalf("w.byPID[%d] = %v, want newWL", pid, owner)
	}

	// Probe the real kernel kqueue registration with EV_ENABLE: if old
	// unregister erroneously queued EV_DELETE, this returns ENOENT.
	_, err := keventRetryEINTR(kq, []unix.Kevent_t{{
		Ident:  uint64(pid),
		Filter: unix.EVFILT_PROC,
		Flags:  unix.EV_ENABLE,
	}}, nil, nil)
	if err != nil {
		t.Fatalf("EV_ENABLE on new lease pid %d failed after old unregister (kqueue filter was wrongly deleted): %v", pid, err)
	}

	w.unregister(newLease)
}
