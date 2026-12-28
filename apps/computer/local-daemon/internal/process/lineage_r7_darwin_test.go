//go:build darwin

package process

import (
	"bytes"
	"context"
	"errors"
	"fmt"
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

// TestR7P1_1_DarwinWatchedExitPlusCoalescedDoubleForkAndBenignPairs verifies
// Codex R7 P1-1: an unmeasured watched child exit coalesced with NOTE_FORK
// never wipes an unexplained child elapsed delta (catching detached double-fork
// sleepers even when a separate-session visible sibling exists), while benign
// single exits and measured same-batch pairs produce zero false positives.
func TestR7P1_1_DarwinWatchedExitPlusCoalescedDoubleForkAndBenignPairs(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not found")
	}
	const script = `
import os, sys, time
d, kind, separate = sys.argv[1:]
def record(name, val):
    with open(os.path.join(d, name), 'w') as f:
        f.write(str(val))
def until(name):
    while not os.path.exists(os.path.join(d, name)):
        time.sleep(0.001)
def double():
    ch = os.fork()
    if ch == 0:
        gp = os.fork()
        if gp == 0:
            os.setsid()
            fd = os.open(os.devnull, os.O_RDWR)
            for j in range(3):
                os.dup2(fd, j)
            os.close(fd)
            os.execve('/bin/sleep', ['sleep', '6'], {})
        record('pid', gp)
        os._exit(0)
    os.waitpid(ch, 0)

if kind in ('watched+coalesced', 'benign', 'benign-measured-pair'):
    a = os.fork()
    if a == 0:
        until('go')
        os._exit(0)
    record('watched', a)
    if kind == 'benign-measured-pair':
        # Keep a as a measurable zombie across the sibling fork, then reap after
        # the watcher batch observes a's exact zombie exit delta.
        until('reap_a')
    os.waitpid(a, 0)
else:
    a = os.fork()
    if a == 0:
        time.sleep(0.02)
        os._exit(0)
    os.waitpid(a, 0)
    time.sleep(0.04)

if kind == 'watched+coalesced':
    double()
if kind in ('watched+coalesced', 'benign-measured-pair', 'benign-sequential-pair'):
    b = os.fork()
    if b == 0:
        if separate == '1':
            os.setsid()
        record('sibling', os.getpid())
        time.sleep(0.16)
        os._exit(0)
    os.waitpid(b, 0)
time.sleep(0.12)
`

	cases := []struct {
		name              string
		kind              string
		separate          string
		withDelay         bool
		expectUnconfirmed bool
	}{
		{name: "watched+coalesced_same_group", kind: "watched+coalesced", separate: "0", withDelay: true, expectUnconfirmed: true},
		{name: "watched+coalesced_separate_session", kind: "watched+coalesced", separate: "1", withDelay: true, expectUnconfirmed: true},
		{name: "benign_single_with_delay", kind: "benign", separate: "0", withDelay: true, expectUnconfirmed: false},
		{name: "benign_measured_pair_same_group", kind: "benign-measured-pair", separate: "0", withDelay: true, expectUnconfirmed: false},
		{name: "benign_sequential_pair_same_group", kind: "benign-sequential-pair", separate: "0", withDelay: false, expectUnconfirmed: false},
		{name: "benign_sequential_pair_separate_session", kind: "benign-sequential-pair", separate: "1", withDelay: false, expectUnconfirmed: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			for trial := range 3 {
				dir := t.TempDir()
				ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
				cmd := exec.CommandContext(ctx, py, "-c", script, dir, tc.kind, tc.separate)
				cmd.Env = r6EnvSlice(fmt.Sprintf("r7-p1-1-%s-%d", tc.name, trial))

				done := make(chan error, 1)
				go func() {
					done <- Run(ctx, cmd, 250*time.Millisecond)
				}()

				w := sharedDarwinWatcher
				if tc.withDelay {
					watched := false
					for range 1500 {
						if raw, readErr := os.ReadFile(filepath.Join(dir, "watched")); readErr == nil {
							pid, _ := strconv.Atoi(strings.TrimSpace(string(raw)))
							w.mu.Lock()
							watched = w.byPID[pid] != nil
							w.mu.Unlock()
							if watched {
								break
							}
						}
						time.Sleep(time.Millisecond)
					}
					if !watched {
						cancel()
						<-done
						t.Fatalf("trial %d: child a was never attached before go", trial)
					}

					var once sync.Once
					hook := func() {
						once.Do(func() {
							_ = os.WriteFile(filepath.Join(dir, "go"), nil, 0o600)
							time.Sleep(60 * time.Millisecond)
						})
					}
					w.onBeforeHandleEvents.Store(&hook)
					w.syncBarrier(newLaunchGuardState())
					w.onBeforeHandleEvents.Store(nil)
					if tc.kind == "benign-measured-pair" {
						_ = os.WriteFile(filepath.Join(dir, "reap_a"), nil, 0o600)
					}
				}

				runErr := <-done
				cancel()

				if raw, readErr := os.ReadFile(filepath.Join(dir, "pid")); readErr == nil {
					if pid, _ := strconv.Atoi(strings.TrimSpace(string(raw))); pid > 1 {
						if tok := r4TrackCleanupPID(t, pid); tok != "" && verifyProcessIdentity(pid, tok) {
							_ = syscall.Kill(pid, syscall.SIGKILL)
						}
					}
				}

				if tc.expectUnconfirmed {
					if !errors.Is(runErr, ErrCleanupUnconfirmed) {
						t.Fatalf("trial %d (%s): silent escape! expected ErrCleanupUnconfirmed, got %v", trial, tc.name, runErr)
					}
				} else if runErr != nil {
					t.Fatalf("trial %d (%s): unexpected error (false positive): %v", trial, tc.name, runErr)
				}
			}
		})
	}
}

// TestR7P2_1_DarwinStartGateCancellationReadyProtocolAndReservedEnvStripping
// verifies Codex R7 P2-1: cancelled pre-exec Start never returns nil, Run with
// a SIGSTOPed helper cancels promptly without hanging, and reserved internal
// start-gate env vars are stripped from the final child environment.
func TestR7P2_1_DarwinStartGateCancellationReadyProtocolAndReservedEnvStripping(t *testing.T) {
	for _, mode := range []string{"cancel-Start", "stop-Run", "stop-RunCommandContext"} {
		t.Run(mode, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()

			var cmd *exec.Cmd
			if mode == "stop-Run" {
				cmd = exec.Command("/usr/bin/true")
			} else {
				cmd = exec.CommandContext(ctx, "/usr/bin/true")
			}
			cmd.Env = r6EnvSlice("r7-p2-1-" + mode)

			w := sharedDarwinWatcher
			w.mu.Lock()
			result := make(chan error, 1)
			go func() {
				if mode == "cancel-Start" {
					result <- Start(cmd)
				} else {
					result <- Run(ctx, cmd, 100*time.Millisecond)
				}
			}()

			pid := 0
			for range 500 {
				if v, ok := launches.Load(cmd); ok {
					l := v.(*ownership)
					l.mu.Lock()
					pid = l.lineageRootPID
					l.mu.Unlock()
					if pid > 1 {
						break
					}
				}
				time.Sleep(time.Millisecond)
			}
			if pid <= 1 {
				w.mu.Unlock()
				t.Fatal("timed out waiting for gate helper PID")
			}
			if mode != "cancel-Start" {
				_ = syscall.Kill(pid, syscall.SIGSTOP)
			}
			cancel()
			time.Sleep(30 * time.Millisecond)
			w.mu.Unlock()

			var err error
			select {
			case err = <-result:
			case <-time.After(450 * time.Millisecond):
				_ = syscall.Kill(pid, syscall.SIGKILL)
				<-result
				t.Fatalf("%s hung >450ms in start gate", mode)
			}
			if err == nil {
				if mode == "cancel-Start" {
					_ = Wait(cmd)
					Release(cmd)
				}
				t.Fatalf("%s unexpectedly returned nil after pre-exec cancellation", mode)
			}
			if _, leaked := launches.Load(cmd); leaked {
				t.Fatalf("%s leaked ownership lease after cancellation", mode)
			}
		})
	}

	t.Run("strips_reserved_env_and_preserves_cmd_fields", func(t *testing.T) {
		dir := t.TempDir()
		cmd := exec.Command(
			"/bin/sh",
			"-c",
			`read v; read f <&3; read g <&4; printf '%s|%s|%s|%s|%s|%s|%s' "$PWD" "$v" "$f" "$g" "$R7_MARK" "$LINGERX_INTERNAL_EXEC_GATE_FD" "$LINGERX_INTERNAL_EXEC_ACK_FD"; printf 'err-ok' >&2`,
		)
		cmd.Dir = dir
		cmd.Env = append(
			r6EnvSlice("r7-p2-1-strip"),
			"R7_MARK=hello",
			envExecGateFD+"=99",
			envExecAckFD+"=100",
		)
		var out, errOut bytes.Buffer
		cmd.Stdout = &out
		cmd.Stderr = &errOut
		cmd.Stdin = strings.NewReader("stdin-line\n")
		attr := &syscall.SysProcAttr{Setsid: true}
		cmd.SysProcAttr = attr

		r1, w1, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer r1.Close()
		_, _ = io.WriteString(w1, "extra1\n")
		_ = w1.Close()

		r2, w2, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer r2.Close()
		_, _ = io.WriteString(w2, "extra2\n")
		_ = w2.Close()

		cmd.ExtraFiles = []*os.File{r1, r2}
		if err := Start(cmd); err != nil {
			t.Fatalf("Start failed: %v", err)
		}
		if err := Wait(cmd); err != nil {
			Release(cmd)
			t.Fatalf("Wait failed: %v", err)
		}
		Release(cmd)

		realDir, _ := filepath.EvalSymlinks(dir)
		want := fmt.Sprintf("%s|stdin-line|extra1|extra2|hello||", realDir)
		if out.String() != want {
			t.Fatalf("unexpected stdout: got %q want %q", out.String(), want)
		}
		if errOut.String() != "err-ok" {
			t.Fatalf("unexpected stderr: got %q", errOut.String())
		}
		if len(cmd.ExtraFiles) != 2 || cmd.ExtraFiles[0] != r1 || cmd.ExtraFiles[1] != r2 || cmd.SysProcAttr != attr || cmd.Dir != dir {
			t.Fatal("Start mutated caller cmd fields")
		}
	})
}

// TestR7P2_2_DarwinStartGateFailedStartWithUnreadIOPipeReturnsImmediately
// verifies Codex R7 P2-2: a failed gated Start with an unread io.Pipe stdin
// returns ENOENT immediately without blocking on stdin copying, keeps
// cmd.Process/cmd.ProcessState nil, and leaks zero leases or FDs.
func TestR7P2_2_DarwinStartGateFailedStartWithUnreadIOPipeReturnsImmediately(t *testing.T) {
	dir := t.TempDir()
	absent := filepath.Join(dir, "does-not-exist")
	unexec := filepath.Join(dir, "unexecutable")
	if err := os.WriteFile(unexec, []byte("data"), 0o600); err != nil {
		t.Fatal(err)
	}

	r, w := io.Pipe()
	defer w.Close()
	defer r.Close()

	cmd := exec.Command(absent)
	cmd.Env = r6EnvSlice("r7-p2-2-pipe")
	cmd.Stdin = r

	done := make(chan error, 1)
	startAt := time.Now()
	go func() {
		done <- Start(cmd)
	}()

	var err error
	select {
	case err = <-done:
	case <-time.After(300 * time.Millisecond):
		_ = w.Close()
		<-done
		t.Fatal("failed gated Start with unread io.Pipe blocked >300ms")
	}
	elapsed := time.Since(startAt)
	if !errors.Is(err, syscall.ENOENT) {
		t.Fatalf("expected ENOENT, got %v (elapsed=%s)", err, elapsed)
	}
	if cmd.Process != nil || cmd.ProcessState != nil {
		t.Fatalf("expected nil Process/ProcessState on failed Start, got process=%v state=%v", cmd.Process, cmd.ProcessState)
	}
	if cmd.Stdin != r {
		t.Fatal("expected original io.Pipe reader to be restored on cmd.Stdin")
	}
	if _, leaked := launches.Load(cmd); leaked {
		t.Fatal("leaked lease on failed Start")
	}

	// Verify EACCES and FD stability across repeated failed Starts.
	countFD := func() int {
		entries, _ := os.ReadDir("/dev/fd")
		return len(entries)
	}
	beforeFD := countFD()
	for _, target := range []string{unexec, absent} {
		for range 4 {
			c := exec.Command(target)
			c.Env = r6EnvSlice("r7-p2-2-errno")
			startErr := Start(c)
			if target == unexec && !errors.Is(startErr, syscall.EACCES) {
				t.Fatalf("expected EACCES for %s, got %v", target, startErr)
			}
			if target == absent && !errors.Is(startErr, syscall.ENOENT) {
				t.Fatalf("expected ENOENT for %s, got %v", target, startErr)
			}
			if c.Process != nil || c.ProcessState != nil {
				t.Fatalf("failed Start populated Process=%v or ProcessState=%v", c.Process, c.ProcessState)
			}
			if _, leaked := launches.Load(c); leaked {
				t.Fatal("leaked lease on failed Start")
			}
		}
	}
	afterFD := countFD()
	if afterFD > beforeFD+1 {
		t.Fatalf("FD leak across failed gated Starts: before=%d after=%d", beforeFD, afterFD)
	}
}

// TestR7P2_3_DarwinStartGateLastWinsEnvAndRawNonUTF8Args verifies Codex R7
// P2-3: duplicate env keys follow os/exec last-wins semantics, raw non-UTF-8
// argument bytes survive bit-for-bit intact, and NUL bytes are rejected.
func TestR7P2_3_DarwinStartGateLastWinsEnvAndRawNonUTF8Args(t *testing.T) {
	t.Run("duplicate_env_last_wins", func(t *testing.T) {
		cmd := exec.Command("/usr/bin/printenv", "R7_MARK")
		cmd.Env = append(r6EnvSlice("r7-p2-3-env"), "R7_MARK=first", "R7_MARK=second")
		var out bytes.Buffer
		cmd.Stdout = &out
		if err := Start(cmd); err != nil {
			t.Fatalf("Start failed: %v", err)
		}
		if err := Wait(cmd); err != nil {
			Release(cmd)
			t.Fatalf("Wait failed: %v", err)
		}
		Release(cmd)
		if got := strings.TrimSpace(out.String()); got != "second" {
			t.Fatalf("expected last-wins duplicate env 'second', got %q", got)
		}
	})

	t.Run("raw_non_utf8_arg_preserved", func(t *testing.T) {
		rawArg := []byte{0x41, 0xff, 0x42}
		cmd := exec.Command("/usr/bin/printf", "%s", string(rawArg))
		cmd.Env = r6EnvSlice("r7-p2-3-bytes")
		var out bytes.Buffer
		cmd.Stdout = &out
		if err := Start(cmd); err != nil {
			t.Fatalf("Start failed: %v", err)
		}
		if err := Wait(cmd); err != nil {
			Release(cmd)
			t.Fatalf("Wait failed: %v", err)
		}
		Release(cmd)
		if !bytes.Equal(out.Bytes(), rawArg) {
			t.Fatalf("raw arg bytes corrupted: got %x want %x", out.Bytes(), rawArg)
		}
	})

	t.Run("nul_byte_rejected_with_EINVAL", func(t *testing.T) {
		cmd := exec.Command("/usr/bin/true", "bad\x00arg")
		cmd.Env = r6EnvSlice("r7-p2-3-nul")
		err := Start(cmd)
		if !errors.Is(err, syscall.EINVAL) {
			t.Fatalf("expected EINVAL for NUL byte arg, got %v", err)
		}
		if _, leaked := launches.Load(cmd); leaked {
			t.Fatal("leaked lease after NUL arg rejection")
		}
	})
}

// TestR7P2_4_ReapLaunchLineageBoundedDoesNotBlockOnWatcherMutex verifies Codex
// R7 P2-4: holding watcher.mu for 350ms does not inflate a 20ms bounded
// ReapLaunchLineage call because barrier enqueue/cancel runs on barrierMu.
func TestR7P2_4_ReapLaunchLineageBoundedDoesNotBlockOnWatcherMutex(t *testing.T) {
	cmd := exec.Command("/bin/sleep", "3")
	cmd.Env = r6EnvSlice("r7-p2-4-budget-mutex")
	if err := Start(cmd); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() {
		_ = cmd.Process.Kill()
		_ = Wait(cmd)
		Release(cmd)
	}()

	w := sharedDarwinWatcher
	w.mu.Lock()
	unlockDone := make(chan struct{})
	time.AfterFunc(350*time.Millisecond, func() {
		w.mu.Unlock()
		close(unlockDone)
	})

	startAt := time.Now()
	rep := ReapLaunchLineage(cmd, 20*time.Millisecond)
	elapsed := time.Since(startAt)
	<-unlockDone

	if elapsed > 120*time.Millisecond {
		t.Fatalf("bounded ReapLaunchLineage blocked on watcher.mu: elapsed=%s (expected <120ms)", elapsed)
	}
	if rep.Remaining == 0 {
		t.Fatalf("expected pending survivor when watcher barrier timed out, got %+v", rep)
	}
}

// TestR7P2_5_DarwinUdataSlabQuarantinePreventsStaleCookieWrapCollision verifies
// Codex R7 P2-5: exhausting or retiring 65,536 udata slab slots without clean
// drains never wraps onto an active/quarantined slot (failing closed with an
// observation gap), and slots reclaim cleanly only after two empty drains.
func TestR7P2_5_DarwinUdataSlabQuarantinePreventsStaleCookieWrapCollision(t *testing.T) {
	w := newDarwinKqueueWatcher()
	w.mu.Lock()
	if !w.ensureStartedLocked() {
		w.mu.Unlock()
		t.Fatal("failed to start isolated darwin kqueue watcher")
	}
	var firstSlot uint32
	var staleUdata *byte
	for i := range len(darwinWatchUdataSlab) {
		slot, ptr, err := w.allocUdataLocked()
		if err != nil {
			w.mu.Unlock()
			t.Fatalf("allocUdataLocked failed early at %d: %v", i, err)
		}
		if i == 0 {
			firstSlot = slot
			staleUdata = ptr
		}
	}
	w.mu.Unlock()
	t.Cleanup(closeDarwinWatcherForTest(w))

	cmd := exec.Command("/bin/sleep", "5")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	}()

	pid := cmd.Process.Pid
	tok := lookupOwnedRootStartTokenPlatform(pid)
	g1 := newLaunchGuardState()
	l1 := &ownership{started: true}
	w.register(l1, 0, pid, tok, LineageTags{LaunchID: "l-exhausted", OperationID: "op-exhausted"}, g1)
	if !g1.hasObservationGap() {
		t.Fatal("expected observation gap when udata slab is exhausted")
	}
	w.mu.Lock()
	attachedWhenExhausted := w.byPID[pid] != nil
	w.mu.Unlock()
	if attachedWhenExhausted {
		t.Fatal("expected watch attachment to be refused when udata slab is exhausted")
	}
	w.unregister(l1)

	// Retire slot 0 WITHOUT draining: it must stay quarantined and refuse reuse.
	w.mu.Lock()
	w.retireUdataSlotLocked(firstSlot)
	_, _, errWhileQuarantined := w.allocUdataLocked()
	w.mu.Unlock()
	if !errors.Is(errWhileQuarantined, errDarwinUdataExhausted) {
		t.Fatalf("expected quarantined slot to refuse immediate reuse, got err=%v", errWhileQuarantined)
	}

	// Two clean barrier drains advance cleanDrainEpoch by +2, maturing slot 0.
	w.syncBarrier(newLaunchGuardState())
	w.syncBarrier(newLaunchGuardState())

	g2 := newLaunchGuardState()
	l2 := &ownership{started: true}
	w.register(l2, 0, pid, tok, LineageTags{LaunchID: "l-reclaimed", OperationID: "op-reclaimed"}, g2)
	defer w.unregister(l2)
	if g2.hasObservationGap() {
		t.Fatalf("expected reclaimed slot attachment to succeed without gap, got %v", g2.gapReason.Load())
	}

	// Inject a stale NOTE_EXIT with a mismatched udata pointer: live watch must stay intact.
	mismatchUdata := &darwinWatchUdataSlab[1]
	if staleUdata == mismatchUdata {
		mismatchUdata = &darwinWatchUdataSlab[2]
	}
	w.handleEvents([]unix.Kevent_t{{
		Ident:  uint64(pid),
		Filter: unix.EVFILT_PROC,
		Fflags: unix.NOTE_EXIT,
		Udata:  mismatchUdata,
	}})

	w.mu.Lock()
	stillWatched := w.byPID[pid] != nil
	w.mu.Unlock()
	if !stillWatched {
		t.Fatal("stale NOTE_EXIT with mismatched cookie deleted active watch")
	}
}
