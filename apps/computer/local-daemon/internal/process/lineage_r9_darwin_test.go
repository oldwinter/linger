//go:build darwin

package process

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func setupIsolatedDarwinWatcherForR9Test(t *testing.T) (*darwinKqueueWatcher, func()) {
	t.Helper()
	w := newDarwinKqueueWatcher()
	setupKQ := func(userIdent uint64) int {
		fd, err := unix.Kqueue()
		if err != nil {
			t.Fatalf("kqueue: %v", err)
		}
		unix.CloseOnExec(fd)
		if _, err := keventRetryEINTR(fd, []unix.Kevent_t{{
			Ident:  userIdent,
			Filter: unix.EVFILT_USER,
			Flags:  unix.EV_ADD | unix.EV_CLEAR,
		}}, nil, nil); err != nil {
			_ = unix.Close(fd)
			t.Fatalf("register user ident %d: %v", userIdent, err)
		}
		return fd
	}
	w.kq = setupKQ(darwinBarrierUserIdent)
	w.exitKQ = setupKQ(darwinExitMetaWakeIdent)
	w.loopDone = make(chan struct{})
	w.exitLoopDone = make(chan struct{})
	w.started = true
	w.barrierKQ = w.kq
	w.barrierStarted = true
	go w.loop(w.kq)

	var resumeOnce sync.Once
	resumeSampler := func() {
		resumeOnce.Do(func() {
			go w.exitSampleLoop(w.exitKQ)
		})
	}
	return w, resumeSampler
}

// TestR9P1_1_DarwinDelayedExitSamplerAdmissionNeverGrantsFalseParentProof
// verifies Codex R9 P1-1: delaying initial exitSampleLoop scheduling while
// main event handling is held across a hidden double-fork + reap + visible
// sibling must NEVER admit a contaminated parent total; Run must return
// ErrCleanupUnconfirmed in both immediate and delayed sampler modes.
func TestR9P1_1_DarwinDelayedExitSamplerAdmissionNeverGrantsFalseParentProof(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not found")
	}

	script := `
import os, sys, time
d = sys.argv[1]
def note(name, val):
    with open(os.path.join(d, name), 'w') as f:
        f.write(str(val))
def wait_file(name):
    p = os.path.join(d, name)
    while not os.path.exists(p):
        time.sleep(0.0005)
a = os.fork()
if a == 0:
    wait_file('exitA')
    os._exit(0)
note('a', a)
wait_file('start')
h = os.fork()
if h == 0:
    g = os.fork()
    if g == 0:
        os.setsid()
        fd = os.open(os.devnull, os.O_RDWR)
        for j in range(3):
            os.dup2(fd, j)
        os.close(fd)
        os.execve('/bin/sleep', ['sleep', '6'], {})
    note('g', g)
    os._exit(0)
os.waitpid(h, 0)
b = os.fork()
if b == 0:
    note('b', os.getpid())
    time.sleep(0.24)
    os._exit(0)
os.waitpid(a, 0)
note('aGone', 1)
os.waitpid(b, 0)
time.sleep(0.12)
`

	for _, mode := range []string{"immediate", "delayed"} {
		t.Run(mode, func(t *testing.T) {
			old := sharedDarwinWatcher
			w, resume := setupIsolatedDarwinWatcherForR9Test(t)
			sharedDarwinWatcher = w
			defer func() { sharedDarwinWatcher = old }()
			defer closeDarwinWatcherForTest(w)()
			defer resume()
			if mode == "immediate" {
				resume()
			}

			dir := t.TempDir()
			ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, py, "-c", script, dir)
			cmd.Env = r6EnvSlice("r9-p1-1-" + mode)

			getInt := func(name string) int {
				b, _ := os.ReadFile(filepath.Join(dir, name))
				v, _ := strconv.Atoi(strings.TrimSpace(string(b)))
				return v
			}
			until := func(cond func() bool) bool {
				for range 2000 {
					if cond() {
						return true
					}
					time.Sleep(time.Millisecond)
				}
				return false
			}
			touch := func(name string) {
				_ = os.WriteFile(filepath.Join(dir, name), nil, 0o600)
			}

			done := make(chan error, 1)
			go func() { done <- Run(ctx, cmd, 250*time.Millisecond) }()

			if !until(func() bool {
				a := getInt("a")
				if a <= 1 {
					return false
				}
				w.mu.Lock()
				defer w.mu.Unlock()
				return w.byPID[a] != nil
			}) {
				cancel()
				<-done
				t.Fatal("child A never attached to darwin watcher")
			}
			w.syncBarrier(newLaunchGuardState())
			aPID := getInt("a")

			var holdOnce sync.Once
			var setupErr string
			hook := func() {
				holdOnce.Do(func() {
					touch("start")
					if !until(func() bool { return getInt("b") > 1 }) {
						setupErr = "sibling B never started"
						return
					}
					resume()
					if !until(func() bool {
						w.exitSamplesMu.Lock()
						defer w.exitSamplesMu.Unlock()
						return w.exitWatchMeta[aPID] != nil
					}) {
						setupErr = "child A metadata never admitted to exitWatchMeta"
						return
					}
					time.Sleep(3 * time.Millisecond)
					touch("exitA")
					if !until(func() bool { return getInt("aGone") == 1 }) {
						setupErr = "child A never reaped"
						return
					}
					time.Sleep(10 * time.Millisecond)
				})
			}
			w.onBeforeHandleEvents.Store(&hook)
			w.syncBarrier(newLaunchGuardState())
			w.onBeforeHandleEvents.Store(nil)

			runErr := <-done
			if gPID := getInt("g"); gPID > 1 {
				if tok := r4TrackCleanupPID(t, gPID); tok != "" && verifyProcessIdentity(gPID, tok) {
					_ = syscall.Kill(gPID, syscall.SIGKILL)
				}
			}
			if setupErr != "" {
				t.Fatalf("mode=%s setup error: %s", mode, setupErr)
			}
			if !errors.Is(runErr, ErrCleanupUnconfirmed) {
				t.Fatalf("mode=%s: expected ErrCleanupUnconfirmed, got %v", mode, runErr)
			}
		})
	}
}

// TestR9P2_1_DarwinExitSamplerBenignImmediatePassesAndDoublyStalledFailsClosed
// verifies Codex R9 P2-1: when exitSampleLoop runs normally while w.loop is
// delayed across a benign reap + later sibling fork, Run confirms cleanup
// cleanly (nil); when both queues are simultaneously stalled across an ESRCH
// reap and subsequent fork (kernel-indistinguishable from a coalesced double
// fork), Run preserves the P1 fail-closed ErrCleanupUnconfirmed result.
func TestR9P2_1_DarwinExitSamplerBenignImmediatePassesAndDoublyStalledFailsClosed(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not found")
	}

	script := `
import os, sys, time
d = sys.argv[1]
def note(name, val):
    with open(os.path.join(d, name), 'w') as f:
        f.write(str(val))
def wait_file(name):
    p = os.path.join(d, name)
    while not os.path.exists(p):
        time.sleep(0.0005)
a = os.fork()
if a == 0:
    wait_file('exitA')
    os._exit(0)
note('a', a)
wait_file('start')
os.waitpid(a, 0)
note('aGone', 1)
time.sleep(0.005)
b = os.fork()
if b == 0:
    note('b', os.getpid())
    time.sleep(0.24)
    os._exit(0)
os.waitpid(b, 0)
time.sleep(0.12)
`

	for _, tc := range []struct {
		mode              string
		expectUnconfirmed bool
	}{
		{mode: "immediate", expectUnconfirmed: false},
		{mode: "delayed_doubly_stalled", expectUnconfirmed: true},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			old := sharedDarwinWatcher
			w, resume := setupIsolatedDarwinWatcherForR9Test(t)
			sharedDarwinWatcher = w
			defer func() { sharedDarwinWatcher = old }()
			defer closeDarwinWatcherForTest(w)()
			defer resume()
			if tc.mode == "immediate" {
				resume()
			}

			dir := t.TempDir()
			ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, py, "-c", script, dir)
			cmd.Env = r6EnvSlice("r9-p2-1-" + tc.mode)

			getInt := func(name string) int {
				b, _ := os.ReadFile(filepath.Join(dir, name))
				v, _ := strconv.Atoi(strings.TrimSpace(string(b)))
				return v
			}
			until := func(cond func() bool) bool {
				for range 2000 {
					if cond() {
						return true
					}
					time.Sleep(time.Millisecond)
				}
				return false
			}
			touch := func(name string) {
				_ = os.WriteFile(filepath.Join(dir, name), nil, 0o600)
			}

			done := make(chan error, 1)
			go func() { done <- Run(ctx, cmd, 250*time.Millisecond) }()

			if !until(func() bool {
				a := getInt("a")
				if a <= 1 {
					return false
				}
				w.mu.Lock()
				defer w.mu.Unlock()
				return w.byPID[a] != nil
			}) {
				cancel()
				<-done
				t.Fatal("child A never attached to darwin watcher")
			}
			w.syncBarrier(newLaunchGuardState())
			if tc.mode == "immediate" {
				// Ensure the already-running exitSampleLoop completes initial
				// admission of child A before hook stalls w.loop and triggers
				// exitA; otherwise CPU scheduling delay turns immediate mode
				// into a doubly-stalled queue before A is admitted.
				w.syncExitSampler(time.Second)
			}

			var holdOnce sync.Once
			var setupErr string
			hook := func() {
				holdOnce.Do(func() {
					touch("start")
					touch("exitA")
					if !until(func() bool { return getInt("b") > 1 }) {
						setupErr = "sibling B never started"
						return
					}
					resume()
					time.Sleep(10 * time.Millisecond)
				})
			}
			w.onBeforeHandleEvents.Store(&hook)
			w.syncBarrier(newLaunchGuardState())
			w.onBeforeHandleEvents.Store(nil)

			runErr := <-done
			if setupErr != "" {
				t.Fatalf("mode=%s setup error: %s", tc.mode, setupErr)
			}
			if tc.expectUnconfirmed {
				if !errors.Is(runErr, ErrCleanupUnconfirmed) {
					t.Fatalf("mode=%s: expected fail-closed ErrCleanupUnconfirmed, got %v", tc.mode, runErr)
				}
			} else if runErr != nil {
				t.Fatalf("mode=%s: unexpected benign rejection: %v", tc.mode, runErr)
			}
		})
	}
}

type r9DataAndErrReader struct {
	err   error
	n     int
	delay time.Duration
}

func (r r9DataAndErrReader) Read(p []byte) (int, error) {
	if r.delay > 0 {
		time.Sleep(r.delay)
	}
	if r.n > len(p) {
		return len(p), r.err
	}
	return r.n, r.err
}

// TestR9P2_2_And_P2_3_StdinReaderErrorsPreservedAcrossDataAndConcurrentRelease
// verifies Codex R9 P2-2 (Wait pins stdinCopy at entry so concurrent Release
// deleting the lease during MarkRootExited never drops a completed reader
// error) and P2-3 (a legal Read returning (n > 0, err) saves non-EOF err
// before attempting the final write so EPIPE never clobbers it).
func TestR9P2_2_And_P2_3_StdinReaderErrorsPreservedAcrossDataAndConcurrentRelease(t *testing.T) {
	sentinel := errors.New("r9-stdin-reader-sentinel")

	t.Run("data_and_error", func(t *testing.T) {
		cmd := exec.Command("/usr/bin/true")
		cmd.Env = r6EnvSlice("r9-p2-3-data-err")
		cmd.Stdin = r9DataAndErrReader{n: 1, delay: 12 * time.Millisecond, err: sentinel}
		if err := Start(cmd); err != nil {
			t.Fatalf("Start failed: %v", err)
		}
		defer Release(cmd)
		if err := Wait(cmd); !errors.Is(err, sentinel) {
			t.Fatalf("expected Wait to surface %v for (n>0, err) Read, got %v", sentinel, err)
		}
	})

	t.Run("release_during_wait_barrier", func(t *testing.T) {
		cmd := exec.Command("/usr/bin/true")
		cmd.Env = r6EnvSlice("r9-p2-2-release-race")
		cmd.Stdin = r9DataAndErrReader{err: sentinel}
		if err := Start(cmd); err != nil {
			t.Fatalf("Start failed: %v", err)
		}
		defer Release(cmd)

		v, ok := launches.Load(cmd)
		if !ok {
			t.Fatal("missing ownership lease after Start")
		}
		lease := v.(*ownership)
		lease.mu.Lock()
		sc := lease.stdinCopy
		lease.mu.Unlock()
		if sc == nil {
			t.Fatal("expected deferredStdinCopy on lease")
		}
		<-sc.done

		stalled := make(chan struct{})
		proceed := make(chan struct{})
		var stallOnce sync.Once
		var proceedOnce sync.Once
		unblock := func() {
			proceedOnce.Do(func() { close(proceed) })
		}
		defer unblock()
		hook := func() {
			stallOnce.Do(func() {
				close(stalled)
				<-proceed
			})
		}
		sharedDarwinWatcher.onBeforeHandleEvents.Store(&hook)
		defer sharedDarwinWatcher.onBeforeHandleEvents.Store(nil)

		waitDone := make(chan error, 1)
		go func() { waitDone <- Wait(cmd) }()

		select {
		case <-stalled:
		case <-time.After(3 * time.Second):
			unblock()
			<-waitDone
			t.Fatal("Wait never entered MarkRootExited watcher barrier")
		}
		rootMarked := false
		for range 2000 {
			lease.mu.Lock()
			exited := lease.rootExited
			lease.mu.Unlock()
			if exited {
				rootMarked = true
				break
			}
			time.Sleep(time.Millisecond)
		}
		if !rootMarked {
			unblock()
			<-waitDone
			t.Fatal("timed out waiting for Wait to mark lease.rootExited before concurrent Release")
		}
		releaseDone := make(chan struct{})
		go func() {
			Release(cmd)
			close(releaseDone)
		}()
		leaseDeleted := false
		for range 2000 {
			if _, still := launches.Load(cmd); !still {
				leaseDeleted = true
				break
			}
			time.Sleep(time.Millisecond)
		}
		if !leaseDeleted {
			unblock()
			<-waitDone
			<-releaseDone
			t.Fatal("timed out waiting for concurrent Release to delete lease from launches map")
		}
		unblock()
		err := <-waitDone
		<-releaseDone
		if !errors.Is(err, sentinel) {
			t.Fatalf("concurrent Release dropped stdin reader error: got %v want %v", err, sentinel)
		}
	})
}

// TestR9P2_4_NulInExistingLaunchIDRejectedBeforeOverride verifies Codex R9
// P2-4: a NUL byte inside caller-supplied LINGERX_LAUNCH_ID is rejected with a
// fork/exec *os.PathError wrapping syscall.EINVAL BEFORE lineage env override
// replaces LINGERX_LAUNCH_ID, without spawning the target.
func TestR9P2_4_NulInExistingLaunchIDRejectedBeforeOverride(t *testing.T) {
	cmd := exec.Command("/usr/bin/true")
	cmd.Env = append(r6EnvSlice("r9-p2-4-nul"), EnvLaunchID+"=x\x00y")
	err := Start(cmd)
	spawned := cmd.Process != nil
	if err == nil {
		_ = Wait(cmd)
		Release(cmd)
	}
	var pe *os.PathError
	if !errors.Is(err, syscall.EINVAL) || !errors.As(err, &pe) || pe.Op != "fork/exec" || spawned {
		t.Fatalf("expected fork/exec *os.PathError(EINVAL) without spawning, got spawned=%v err=%v", spawned, err)
	}
}

// TestR9P2_5_FailedPreflightValidationClosesPreCreatedExecPipes verifies Codex
// R9 P2-5: both existing cmd.Err and preflight NUL validation failures close
// os/exec's private pipe descriptors via Cmd.Start() without spawning, leaving
// zero stranded FDs after caller pipe ends are closed.
func TestR9P2_5_FailedPreflightValidationClosesPreCreatedExecPipes(t *testing.T) {
	countFD := func() int {
		entries, err := os.ReadDir("/dev/fd")
		if err != nil {
			t.Fatalf("readdir /dev/fd: %v", err)
		}
		return len(entries)
	}

	for _, mode := range []string{"cmdErr", "nul"} {
		t.Run(mode, func(t *testing.T) {
			before := countFD()
			var callerPipes []io.Closer
			var cmds []*exec.Cmd
			for range 6 {
				cmd := exec.Command("/usr/bin/true", "bad\x00arg")
				sentinel := errors.New("r9-lookup-failed")
				if mode == "cmdErr" {
					cmd.Err = sentinel
				}
				inP, err := cmd.StdinPipe()
				if err != nil {
					t.Fatalf("StdinPipe: %v", err)
				}
				outP, err := cmd.StdoutPipe()
				if err != nil {
					t.Fatalf("StdoutPipe: %v", err)
				}
				errP, err := cmd.StderrPipe()
				if err != nil {
					t.Fatalf("StderrPipe: %v", err)
				}
				cmds = append(cmds, cmd)
				callerPipes = append(callerPipes, inP, outP, errP)

				startErr := Start(cmd)
				if startErr == nil || cmd.Process != nil {
					t.Fatalf("expected preflight failure without spawn, got err=%v proc=%v", startErr, cmd.Process)
				}
				if mode == "cmdErr" {
					if !errors.Is(startErr, sentinel) || !errors.Is(cmd.Err, sentinel) {
						t.Fatalf("cmd.Err precedence not preserved: err=%v cmd.Err=%v", startErr, cmd.Err)
					}
				} else {
					var pe *os.PathError
					if !errors.Is(startErr, syscall.EINVAL) || !errors.As(startErr, &pe) || cmd.Err != nil {
						t.Fatalf("expected fork/exec EINVAL with restored nil cmd.Err, got err=%v cmd.Err=%v", startErr, cmd.Err)
					}
				}
			}
			for _, p := range callerPipes {
				_ = p.Close()
			}
			after := countFD()
			for _, c := range cmds {
				if f, ok := c.Stdin.(*os.File); ok {
					_ = f.Close()
				}
				if f, ok := c.Stdout.(*os.File); ok {
					_ = f.Close()
				}
				if f, ok := c.Stderr.(*os.File); ok {
					_ = f.Close()
				}
			}
			if after > before {
				t.Fatalf("mode=%s stranded child exec pipe FDs: before=%d after=%d", mode, before, after)
			}
		})
	}
}

// TestR9P2_6_InheritedNilEnvWithCustomDirPreservesPWDWhenSanitizing verifies
// Codex R9 P2-6: when cmd.Env is nil, reserved gate env keys are present in
// the parent process environment, and cmd.Dir is customized, owned Start uses
// cmd.Environ() so PWD matches standard os/exec while stripping both reserved
// keys and leaving cmd.Env nil.
func TestR9P2_6_InheritedNilEnvWithCustomDirPreservesPWDWhenSanitizing(t *testing.T) {
	dir := t.TempDir()
	t.Setenv(envExecGateFD, "79")
	t.Setenv(envExecAckFD, "80")

	stdCmd := exec.Command("/usr/bin/printenv", "PWD")
	stdCmd.Dir = dir
	stdOut, err := stdCmd.Output()
	if err != nil {
		t.Fatalf("standard printenv PWD failed: %v", err)
	}

	ownedCmd := exec.Command("/usr/bin/printenv", "PWD")
	ownedCmd.Dir = dir
	var ownedOut bytes.Buffer
	ownedCmd.Stdout = &ownedOut
	if err := Start(ownedCmd); err != nil {
		t.Fatalf("owned Start failed: %v", err)
	}
	defer Release(ownedCmd)
	if err := Wait(ownedCmd); err != nil {
		t.Fatalf("owned Wait failed: %v", err)
	}

	got := strings.TrimSpace(ownedOut.String())
	want := strings.TrimSpace(string(stdOut))
	if got != want || got != dir {
		t.Fatalf("owned PWD mismatch: got %q, standard %q, dir %q", got, want, dir)
	}
	if ownedCmd.Env != nil {
		t.Fatalf("expected caller cmd.Env to remain nil, got %v", ownedCmd.Env)
	}
}

// TestR12_DarwinBarrierSingleSlowDrainPassWithEmptyQueueDoesNotMarkFloodGap
// verifies that when a single handleEvents pass inside the barrier drain loop
// exceeds darwinMaxBarrierDrainDuration under CPU load and leaves kq empty,
// the final non-blocking probe confirms dn == 0 instead of falsely marking a
// continuous event flood observation gap.
func TestR12_DarwinBarrierSingleSlowDrainPassWithEmptyQueueDoesNotMarkFloodGap(t *testing.T) {
	w, resume := setupIsolatedDarwinWatcherForR9Test(t)
	defer closeDarwinWatcherForTest(w)()
	resume()

	var calls int
	hook := func() {
		calls++
		switch calls {
		case 1:
			// Queue one event so pass 0 of the barrier drain loop runs
			// handleEvents while leaving kq empty afterward.
			_, _ = keventRetryEINTR(w.kq, []unix.Kevent_t{{
				Ident:  darwinBarrierUserIdent,
				Filter: unix.EVFILT_USER,
				Fflags: unix.NOTE_TRIGGER,
			}}, nil, nil)
		case 2:
			// Simulate a single slow handleEvents pass exceeding the barrier
			// drain wall-time budget with zero subsequent events queued.
			time.Sleep(darwinMaxBarrierDrainDuration + 15*time.Millisecond)
		}
	}
	w.onBeforeHandleEvents.Store(&hook)
	defer w.onBeforeHandleEvents.Store(nil)

	guard := newLaunchGuardState()
	w.syncBarrier(guard)

	if guard.hasObservationGap() {
		t.Fatalf("unexpected observation gap after single slow drain pass with empty kq: %v", guard.gapReason.Load())
	}
}
