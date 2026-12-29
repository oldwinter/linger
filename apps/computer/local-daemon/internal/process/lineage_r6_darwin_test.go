//go:build darwin

package process

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func r6EnvSlice(op string) []string {
	return r4EnvSlice(InjectLineageEnv(map[string]string{"PATH": os.Getenv("PATH")}, LineageTags{OperationID: op}))
}

func closeDarwinWatcherForTest(w *darwinKqueueWatcher) func() {
	var once sync.Once
	w.mu.Lock()
	loopDone := w.loopDone
	exitLoopDone := w.exitLoopDone
	w.mu.Unlock()
	return func() {
		once.Do(func() {
			w.mu.Lock()
			kq := w.kq
			w.kq = -1
			exitKQ := w.exitKQ
			w.exitKQ = -1
			if loopDone == nil {
				loopDone = w.loopDone
			}
			if exitLoopDone == nil {
				exitLoopDone = w.exitLoopDone
			}
			w.mu.Unlock()
			w.barrierMu.Lock()
			w.barrierKQ = -1
			w.barrierMu.Unlock()
			if kq >= 0 {
				_ = unix.Close(kq)
			}
			if exitKQ >= 0 {
				_ = unix.Close(exitKQ)
			}
			if loopDone != nil {
				<-loopDone
			}
			if exitLoopDone != nil {
				<-exitLoopDone
			}
		})
	}
}

// TestR6P1_1_DarwinDoubleForkControlCoalescedAndNestedAlwaysDetectGap reproduces
// Codex R6 P1-1 across all three double-fork variants (control, coalesced with
// a visible sibling, and nested inside a newly forked child) with a 60ms
// watcher delay, verifying zero silent escapes.
func TestR6P1_1_DarwinDoubleForkControlCoalescedAndNestedAlwaysDetectGap(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not found")
	}
	const script = `
import os, sys, time
d, kind = sys.argv[1:]
open(d + "/ready", "w").close()
while not os.path.exists(d + "/go"):
    time.sleep(0.001)

def double():
    ch = os.fork()
    if ch == 0:
        gp = os.fork()
        if gp == 0:
            os.setsid()
            fd = os.open(os.devnull, os.O_RDWR)
            for i in range(3):
                os.dup2(fd, i)
            os.close(fd)
            os.execve("/bin/sleep", ["sleep", "8"], {})
        with open(d + "/pid", "w") as f:
            f.write(str(gp))
        os._exit(0)
    os.waitpid(ch, 0)

if kind == "nested":
    x = os.fork()
    if x == 0:
        double()
        time.sleep(0.16)
        os._exit(0)
    os.waitpid(x, 0)
else:
    double()
    if kind == "coalesced":
        x = os.fork()
        if x == 0:
            time.sleep(0.16)
            os._exit(0)
        os.waitpid(x, 0)
time.sleep(0.15)
`

	for _, variant := range []string{"control", "coalesced", "nested"} {
		t.Run(variant, func(t *testing.T) {
			for trial := range 3 {
				d := t.TempDir()
				ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
				cmd := exec.CommandContext(ctx, py, "-c", script, d, variant)
				cmd.Env = r6EnvSlice(fmt.Sprintf("r6-p1-1-%s-%d", variant, trial))
				res := make(chan error, 1)
				go func() { res <- Run(ctx, cmd, 250*time.Millisecond) }()

				readyDeadline := time.Now().Add(3 * time.Second)
				for time.Now().Before(readyDeadline) {
					if _, serr := os.Stat(filepath.Join(d, "ready")); serr == nil {
						break
					}
					time.Sleep(2 * time.Millisecond)
				}

				var once sync.Once
				hook := func() {
					once.Do(func() {
						_ = os.WriteFile(filepath.Join(d, "go"), nil, 0o600)
						time.Sleep(60 * time.Millisecond)
					})
				}
				sharedDarwinWatcher.onBeforeHandleEvents.Store(&hook)
				sharedDarwinWatcher.syncBarrier(newLaunchGuardState())
				sharedDarwinWatcher.onBeforeHandleEvents.Store(nil)

				runErr := <-res
				cancel()

				raw, rerr := os.ReadFile(filepath.Join(d, "pid"))
				if rerr != nil {
					t.Fatalf("trial %d: pid file missing: %v", trial, rerr)
				}
				pid, perr := strconv.Atoi(strings.TrimSpace(string(raw)))
				if perr != nil || pid <= 1 {
					t.Fatalf("trial %d: invalid pid %q", trial, string(raw))
				}
				tok := r4TrackCleanupPID(t, pid)
				alive := tok != "" && verifyProcessIdentity(pid, tok)
				if alive {
					_ = syscall.Kill(pid, syscall.SIGKILL)
				}
				if alive && !errors.Is(runErr, ErrCleanupUnconfirmed) {
					t.Fatalf("variant=%s trial=%d: detached survivor pid=%d escaped with err=%v, want ErrCleanupUnconfirmed", variant, trial, pid, runErr)
				}
			}
		})
	}
}

// TestR6P1_2_DarwinBarrierFloodAndChainNeverStarve reproduces Codex R6 P1-2:
// under both sustained infinite trigger floods and 193 chained overlapping
// triggers, initial barrier waiters complete promptly without starvation while
// recording an observation gap when drain budgets exhaust.
func TestR6P1_2_DarwinBarrierFloodAndChainNeverStarve(t *testing.T) {
	t.Run("sustained_trigger_flood", func(t *testing.T) {
		w := newDarwinKqueueWatcher()
		w.mu.Lock()
		ok := w.ensureStartedLocked()
		w.mu.Unlock()
		if !ok {
			t.Fatal("failed to start isolated darwin kqueue watcher")
		}
		t.Cleanup(closeDarwinWatcherForTest(w))

		var more atomic.Bool
		more.Store(true)
		hook := func() {
			if more.Load() {
				w.mu.Lock()
				kq := w.kq
				w.mu.Unlock()
				if kq >= 0 {
					_, _ = keventRetryEINTR(kq, []unix.Kevent_t{{
						Ident:  darwinBarrierUserIdent,
						Filter: unix.EVFILT_USER,
						Fflags: unix.NOTE_TRIGGER,
					}}, nil, nil)
				}
				time.Sleep(1 * time.Millisecond)
			}
		}
		w.onBeforeHandleEvents.Store(&hook)

		g := newLaunchGuardState()
		var done atomic.Int64
		var wg sync.WaitGroup
		for range 24 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				w.syncBarrier(g)
				done.Add(1)
			}()
		}

		// Wait up to 400ms WHILE the trigger flood is still running; all 24
		// initial waiters must finish before the flood stops.
		deadline := time.Now().Add(400 * time.Millisecond)
		for time.Now().Before(deadline) && done.Load() < 24 {
			time.Sleep(10 * time.Millisecond)
		}
		finishedDuringFlood := done.Load()
		more.Store(false)
		wg.Wait()

		if finishedDuringFlood != 24 {
			t.Fatalf("initial waiters starved during sustained flood: finished=%d/24", finishedDuringFlood)
		}
		if !g.hasObservationGap() {
			t.Fatal("expected observation gap to be recorded when drain budget exhausted under flood")
		}
	})

	t.Run("chained_overlapping_triggers", func(t *testing.T) {
		w := newDarwinKqueueWatcher()
		w.mu.Lock()
		ok := w.ensureStartedLocked()
		w.mu.Unlock()
		if !ok {
			t.Fatal("failed to start isolated darwin kqueue watcher")
		}
		t.Cleanup(closeDarwinWatcherForTest(w))

		g := newLaunchGuardState()
		var calls, finished, first24 atomic.Int64
		var first24At193 atomic.Int64
		var wg sync.WaitGroup
		gate := make(chan struct{})
		hook := func() {
			<-gate
			i := calls.Add(1)
			if i > 193 {
				return
			}
			w.barrierMu.Lock()
			n := w.barrierSeq
			w.barrierMu.Unlock()
			wg.Add(1)
			go func() {
				defer wg.Done()
				w.syncBarrier(g)
				finished.Add(1)
			}()
			for {
				w.barrierMu.Lock()
				added := w.barrierSeq > n
				w.barrierMu.Unlock()
				if added {
					break
				}
				runtime.Gosched()
			}
			if i == 193 {
				first24At193.Store(first24.Load())
			}
		}
		w.onBeforeHandleEvents.Store(&hook)

		for range 24 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				w.syncBarrier(g)
				first24.Add(1)
			}()
		}
		for {
			w.barrierMu.Lock()
			added := w.barrierSeq == 24
			w.barrierMu.Unlock()
			if added {
				break
			}
			runtime.Gosched()
		}
		close(gate)

		allDone := make(chan struct{})
		go func() {
			wg.Wait()
			close(allDone)
		}()
		select {
		case <-allDone:
		case <-time.After(5 * time.Second):
			t.Fatalf("chained barriers hung: first24=%d finished=%d", first24.Load(), finished.Load())
		}
		if first24At193.Load() != 24 {
			t.Fatalf("initial 24 waiters starved during 193 chained triggers: done=%d/24", first24At193.Load())
		}
	})
}

// TestR6P2_1_DarwinStartGatePreventsFastRootESRCH reproduces Codex R6 P2-1:
// fast /usr/bin/true launches must attach kqueue before execve via the
// controlled start gate so 0/5 lock-held trials and 0/60 unlocked trials hit
// ESRCH or false observation gaps, while execve errors still surface cleanly.
func TestR6P2_1_DarwinStartGatePreventsFastRootESRCH(t *testing.T) {
	for _, held := range []bool{true, false} {
		name := "unlocked_60"
		count := 60
		if held {
			name = "watcher_lock_held_15ms"
			count = 5
		}
		t.Run(name, func(t *testing.T) {
			for i := range count {
				ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
				cmd := exec.CommandContext(ctx, "/usr/bin/true")
				cmd.Env = r6EnvSlice(fmt.Sprintf("r6-p2-1-%s-%d", name, i))
				if held {
					sharedDarwinWatcher.mu.Lock()
				}
				res := make(chan error, 1)
				go func() { res <- Run(ctx, cmd, 250*time.Millisecond) }()

				if held {
					deadline := time.Now().Add(2 * time.Second)
					for time.Now().Before(deadline) {
						if v, ok := launches.Load(cmd); ok {
							l := v.(*ownership)
							l.mu.Lock()
							pid := l.lineageRootPID
							l.mu.Unlock()
							if pid > 1 {
								break
							}
						}
						time.Sleep(100 * time.Microsecond)
					}
					time.Sleep(15 * time.Millisecond)
					sharedDarwinWatcher.mu.Unlock()
				}

				err := <-res
				cancel()
				if err != nil {
					t.Fatalf("held=%t trial=%d: Run(/usr/bin/true) returned %v, want nil", held, i, err)
				}
			}
		})
	}

	t.Run("exec_error_propagates_and_cleans_up", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		missing := filepath.Join(t.TempDir(), "does-not-exist-r6")
		cmd := exec.CommandContext(ctx, missing)
		cmd.Env = r6EnvSlice("r6-p2-1-enoent")
		err := Start(cmd)
		if !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("Start(missing) = %v, want os.ErrNotExist", err)
		}
		if _, leaked := launches.Load(cmd); leaked {
			t.Fatal("failed gated Start leaked ownership lease")
		}
	})
}

// TestR6P2_2_ReapLaunchLineagePositiveBudgetRespectsDeadline reproduces Codex
// R6 P2-2: ReapLaunchLineage(cmd, 20ms) with a 350ms watcher delay must bound
// the initial barrier wait to the caller's 20ms budget rather than blocking
// unboundedly first.
func TestR6P2_2_ReapLaunchLineagePositiveBudgetRespectsDeadline(t *testing.T) {
	cmd := exec.Command("/bin/sleep", "5")
	cmd.Env = r6EnvSlice("r6-p2-2-bound")
	if err := Start(cmd); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() {
		_ = cmd.Process.Kill()
		_ = Wait(cmd)
		Release(cmd)
	}()

	var once sync.Once
	hook := func() {
		once.Do(func() {
			time.Sleep(350 * time.Millisecond)
		})
	}
	sharedDarwinWatcher.onBeforeHandleEvents.Store(&hook)
	t.Cleanup(func() {
		sharedDarwinWatcher.onBeforeHandleEvents.Store(nil)
	})

	start := time.Now()
	report := ReapLaunchLineage(cmd, 20*time.Millisecond)
	elapsed := time.Since(start)
	if elapsed >= 200*time.Millisecond {
		t.Fatalf("ReapLaunchLineage(20ms) blocked for %v (unbounded barrier ran first)", elapsed)
	}
	if report.Remaining == 0 {
		t.Fatalf("expected Remaining > 0 on timed-out barrier, got %+v", report)
	}
}

// TestR6P2_5_DarwinStaleQueuedNoteExitNeverDeletesNewLeaseWatch reproduces
// Codex R6 P2-5: a stale queued NOTE_EXIT carrying no Udata or an earlier
// registration cookie must never delete a newer active lease's watch on a
// reused PID.
func TestR6P2_5_DarwinStaleQueuedNoteExitNeverDeletesNewLeaseWatch(t *testing.T) {
	w := newDarwinKqueueWatcher()
	w.mu.Lock()
	ok := w.ensureStartedLocked()
	w.mu.Unlock()
	if !ok {
		t.Fatal("failed to start isolated darwin kqueue watcher")
	}
	t.Cleanup(closeDarwinWatcherForTest(w))

	c := exec.Command("/bin/sleep", "5")
	if err := c.Start(); err != nil {
		t.Fatalf("start sleep: %v", err)
	}
	defer func() {
		_ = c.Process.Kill()
		_ = c.Wait()
	}()

	pid := c.Process.Pid
	tok := lookupOwnedRootStartTokenPlatform(pid)
	g := newLaunchGuardState()
	lease := &ownership{started: true}
	w.register(lease, 0, pid, tok, LineageTags{LaunchID: "new-r6", OperationID: "new-r6"}, g)
	defer w.unregister(lease)

	w.mu.Lock()
	cur := w.byPID[pid]
	staleUdata := &darwinWatchUdataSlab[0]
	if cur != nil && cur.udata == staleUdata {
		staleUdata = &darwinWatchUdataSlab[1]
	}
	w.mu.Unlock()
	if cur == nil {
		t.Fatalf("pid %d not registered in byPID", pid)
	}

	// Inject stale NOTE_EXIT events with nil Udata and with an older slab cookie.
	w.handleEvents([]unix.Kevent_t{
		{Ident: uint64(pid), Filter: unix.EVFILT_PROC, Fflags: unix.NOTE_EXIT, Udata: nil},
		{Ident: uint64(pid), Filter: unix.EVFILT_PROC, Fflags: unix.NOTE_EXIT, Udata: staleUdata},
	})

	w.mu.Lock()
	after := w.byPID[pid]
	w.mu.Unlock()
	if after != cur {
		t.Fatalf("stale NOTE_EXIT deleted active watch for reused pid %d: after=%v", pid, after)
	}
	if g.hasObservationGap() {
		t.Fatal("stale NOTE_EXIT unexpectedly marked observation gap on new lease")
	}
}
