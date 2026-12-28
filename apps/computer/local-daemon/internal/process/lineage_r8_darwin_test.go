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
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// TestR8P1_1_DarwinSplitBatchEscapeAndBenignCoalescedPairs verifies Codex R8
// P1-1 across BOTH schedules:
//  1. Split-batch escape: NOTE_EXIT(a) dequeues first, hook stalls before
//     handling while parent reaps a, double-forks setsid /bin/sleep, and forks
//     a visible sibling (same-group or separate-session) leaving NOTE_FORK(root)
//     queued -> staged reconciliation never absorbs the unobserved reap and Run
//     returns ErrCleanupUnconfirmed 100% of trials.
//  2. Benign coalesced pair: 60ms delay with NO double-fork -> independent
//     exitSampleLoop proves pre-fork elapsed accounting and Run returns nil
//     with zero false positives.
func TestR8P1_1_DarwinSplitBatchEscapeAndBenignCoalescedPairs(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not found")
	}
	const script = `
import os, sys, time
d, mode, separate = sys.argv[1:]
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

a = os.fork()
if a == 0:
    until('go')
    os._exit(0)
record('watched', a)
os.waitpid(a, 0)

if mode == 'split-escape':
    until('exitDequeued')
    double()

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
		mode              string
		separate          string
		expectUnconfirmed bool
	}{
		{name: "split_escape_same_group", mode: "split-escape", separate: "0", expectUnconfirmed: true},
		{name: "split_escape_separate_session", mode: "split-escape", separate: "1", expectUnconfirmed: true},
		{name: "benign_coalesced_same_group", mode: "benign-coalesced", separate: "0", expectUnconfirmed: false},
		{name: "benign_coalesced_separate_session", mode: "benign-coalesced", separate: "1", expectUnconfirmed: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			for trial := range 3 {
				dir := t.TempDir()
				ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
				cmd := exec.CommandContext(ctx, py, "-c", script, dir, tc.mode, tc.separate)
				cmd.Env = r6EnvSlice(fmt.Sprintf("r8-p1-1-%s-%d", tc.name, trial))

				done := make(chan error, 1)
				go func() {
					done <- Run(ctx, cmd, 250*time.Millisecond)
				}()

				w := sharedDarwinWatcher
				watched := false
				watchedChildPID := 0
				for range 1500 {
					if raw, readErr := os.ReadFile(filepath.Join(dir, "watched")); readErr == nil {
						pid, _ := strconv.Atoi(strings.TrimSpace(string(raw)))
						w.mu.Lock()
						watched = w.byPID[pid] != nil
						w.mu.Unlock()
						if watched {
							watchedChildPID = pid
							break
						}
					}
					time.Sleep(time.Millisecond)
				}
				if !watched {
					cancel()
					<-done
					t.Fatalf("trial %d: child a was never attached", trial)
				}
				var launchGuard *launchGuardState
				if v, ok := launches.Load(cmd); ok {
					lease := v.(*ownership)
					lease.mu.Lock()
					launchGuard = lease.lineageGuard
					lease.mu.Unlock()
				}
				admittedBeforeGo := false
				eligibleBeforeGo := false

				if tc.mode == "split-escape" {
					w.syncBarrier(newLaunchGuardState())
					var once sync.Once
					hook := func() {
						once.Do(func() {
							_ = os.WriteFile(filepath.Join(dir, "exitDequeued"), nil, 0o600)
							for range 150 {
								if _, statErr := os.Stat(filepath.Join(dir, "sibling")); statErr == nil {
									break
								}
								time.Sleep(time.Millisecond)
							}
						})
					}
					w.onBeforeHandleEvents.Store(&hook)
					_ = os.WriteFile(filepath.Join(dir, "go"), nil, 0o600)
					for range 300 {
						if _, statErr := os.Stat(filepath.Join(dir, "sibling")); statErr == nil {
							break
						}
						time.Sleep(time.Millisecond)
					}
					w.syncBarrier(newLaunchGuardState())
					w.onBeforeHandleEvents.Store(nil)
				} else {
					// Wait for exitSampleLoop to finish initial Step 5
					// admission of child a so this schedule exercises the
					// admitted benign path cleanly (the unadmitted delayed
					// schedule is covered separately below).
					w.syncExitSampler(time.Second)
					w.exitSamplesMu.Lock()
					if m := w.exitWatchMeta[watchedChildPID]; m != nil {
						admittedBeforeGo = true
						eligibleBeforeGo = m.proofEligible
					}
					w.exitSamplesMu.Unlock()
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
					var gap any
					if launchGuard != nil {
						gap = launchGuard.gapReason.Load()
					}
					t.Fatalf("trial %d (%s): unexpected false positive: %v (gap=%v admitted=%v eligible=%v)",
						trial, tc.name, runErr, gap, admittedBeforeGo, eligibleBeforeGo)
				}
			}
		})
	}

	// Deliberately delayed-admission control: when exitSampleLoop has not
	// admitted child a before the benign reap + sibling fork occur under a
	// 60ms main-loop stall, Run must fail closed with ErrCleanupUnconfirmed.
	t.Run("benign_coalesced_delayed_admission_fails_closed", func(t *testing.T) {
		old := sharedDarwinWatcher
		w, resume := setupIsolatedDarwinWatcherForR9Test(t)
		sharedDarwinWatcher = w
		defer func() { sharedDarwinWatcher = old }()
		defer closeDarwinWatcherForTest(w)()
		defer resume()

		dir := t.TempDir()
		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, py, "-c", script, dir, "benign-coalesced", "0")
		cmd.Env = r6EnvSlice("r8-p1-1-delayed-admit")

		done := make(chan error, 1)
		go func() {
			done <- Run(ctx, cmd, 250*time.Millisecond)
		}()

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
			t.Fatal("child a was never attached")
		}

		var once sync.Once
		hook := func() {
			once.Do(func() {
				_ = os.WriteFile(filepath.Join(dir, "go"), nil, 0o600)
				time.Sleep(60 * time.Millisecond)
				resume()
			})
		}
		w.onBeforeHandleEvents.Store(&hook)
		w.syncBarrier(newLaunchGuardState())
		w.onBeforeHandleEvents.Store(nil)

		runErr := <-done
		if !errors.Is(runErr, ErrCleanupUnconfirmed) {
			t.Fatalf("delayed admission schedule: expected fail-closed ErrCleanupUnconfirmed, got %v", runErr)
		}
	})
}

// TestR8P2_1_ReservedGateEnvStrippedOnUntrackedCredentialInheritedAndGated
// verifies Codex R8 P2-1, R9 P3-1, and R10 P2-B: reserved internal start-gate
// env vars are stripped on every launch mode (untracked, Credential bypass,
// inherited env with custom Dir PWD update, and gated launches), exact KEY=VALUE
// entries are checked without substring matching or dumping unrelated inherited
// environment values, and caller cmd.Env entries are restored cleanly.
func TestR8P2_1_ReservedGateEnvStrippedOnUntrackedCredentialInheritedAndGated(t *testing.T) {
	parseEnvZero := func(raw []byte) map[string]string {
		out := make(map[string]string)
		for _, entry := range bytes.Split(raw, []byte{0}) {
			if len(entry) == 0 {
				continue
			}
			k, v, ok := strings.Cut(string(entry), "=")
			if ok {
				out[k] = v
			}
		}
		return out
	}

	for _, tc := range []string{"untracked", "credential", "gated", "inherited"} {
		t.Run(tc, func(t *testing.T) {
			dir := t.TempDir()
			cmd := exec.Command("/usr/bin/env", "-0")
			cmd.Dir = dir
			var out bytes.Buffer
			cmd.Stdout = &out

			switch tc {
			case "untracked":
				cmd.Env = []string{
					"KEEP_KEY=keep",
					"BACKUP_" + envExecGateFD + "=unused",
					envExecGateFD + "=93",
					envExecAckFD + "=94",
				}
			case "credential":
				cmd.Env = append(r6EnvSlice("r8-p2-1-cred"), "BACKUP_"+envExecGateFD+"=unused", envExecGateFD+"=93", envExecAckFD+"=94")
				cmd.SysProcAttr = &syscall.SysProcAttr{
					Credential: &syscall.Credential{
						Uid:         uint32(os.Getuid()),
						Gid:         uint32(os.Getgid()),
						NoSetGroups: true,
					},
				}
			case "gated":
				cmd.Env = append(r6EnvSlice("r8-p2-1-gated"), "BACKUP_"+envExecGateFD+"=unused", envExecGateFD+"=93", envExecAckFD+"=94")
			case "inherited":
				t.Setenv("BACKUP_"+envExecGateFD, "unused")
				t.Setenv("OLDPWD", "/unrelated/oldpwd")
				t.Setenv(envExecGateFD, "93")
				t.Setenv(envExecAckFD, "94")
				cmd.Env = nil
			}
			origEnv := slices.Clone(cmd.Env)

			if err := Start(cmd); err != nil {
				t.Fatalf("%s Start failed: %v", tc, err)
			}
			defer Release(cmd)
			if err := Wait(cmd); err != nil {
				t.Fatalf("%s Wait failed: %v", tc, err)
			}

			envMap := parseEnvZero(out.Bytes())
			if len(envMap) == 0 {
				t.Fatalf("%s produced empty env dump", tc)
			}
			for _, key := range []string{envExecGateFD, envExecAckFD} {
				if _, leaked := envMap[key]; leaked {
					t.Fatalf("%s leaked reserved gate env var %s", tc, key)
				}
			}
			if got, ok := envMap["BACKUP_"+envExecGateFD]; !ok || got != "unused" {
				t.Fatalf("%s altered unrelated key %s (present=%v)", tc, "BACKUP_"+envExecGateFD, ok)
			}
			switch tc {
			case "inherited":
				if cmd.Env != nil {
					t.Fatalf("inherited mode mutated cmd.Env to non-nil (%d entries)", len(cmd.Env))
				}
				if gotOldPWD, ok := envMap["OLDPWD"]; !ok || gotOldPWD != "/unrelated/oldpwd" {
					t.Fatalf("inherited mode altered unrelated key OLDPWD (present=%v)", ok)
				}
				if gotPWD, ok := envMap["PWD"]; !ok || gotPWD != dir {
					t.Fatalf("inherited mode PWD mismatch (present=%v)", ok)
				}
			case "untracked":
				if !slices.Equal(origEnv, cmd.Env) {
					t.Fatalf("untracked mode mutated caller cmd.Env (len got=%d want=%d)", len(cmd.Env), len(origEnv))
				}
				if got, ok := envMap["KEEP_KEY"]; !ok || got != "keep" {
					t.Fatalf("untracked mode lost non-reserved key KEEP_KEY (present=%v)", ok)
				}
			default:
				// Tracked launches append exactly one LINGERX_LAUNCH_ID entry;
				// verify original caller entries remain intact and the appended
				// entry is specifically a non-empty LINGERX_LAUNCH_ID.
				if len(cmd.Env) != len(origEnv)+1 || !slices.Equal(origEnv, cmd.Env[:len(origEnv)]) {
					t.Fatalf("%s mutated caller cmd.Env (len got=%d want=%d)", tc, len(cmd.Env), len(origEnv)+1)
				}
				extraKey, extraVal, hasEq := strings.Cut(cmd.Env[len(origEnv)], "=")
				if !hasEq || extraKey != EnvLaunchID || extraVal == "" {
					t.Fatalf("%s appended unexpected env key %q (hasEq=%v nonEmpty=%v)", tc, extraKey, hasEq, extraVal != "")
				}
				if childLaunch, ok := envMap[EnvLaunchID]; !ok || childLaunch != extraVal {
					t.Fatalf("%s child env missing expected %s (present=%v)", tc, EnvLaunchID, ok)
				}
			}
		})
	}
}

// TestR8P2_2_SuccessfulGatedStdinClosesWritersOnWaitReleaseAndSurfacesReadErrors
// verifies Codex R8 P2-2: successful gated commands with blocking io.Pipe stdin
// close stdin writer FDs synchronously on Wait/Release (no FD growth before
// caller unblocks pipes), and failing stdin readers surface their error.
func TestR8P2_2_SuccessfulGatedStdinClosesWritersOnWaitReleaseAndSurfacesReadErrors(t *testing.T) {
	runTrue := func(reader io.Reader) error {
		cmd := exec.Command("/usr/bin/true")
		cmd.Env = r6EnvSlice("r8-p2-2-stdin")
		cmd.Stdin = reader
		if err := Start(cmd); err != nil {
			t.Fatalf("Start failed: %v", err)
		}
		err := Wait(cmd)
		Release(cmd)
		return err
	}
	// Warm up shared watcher descriptors before counting FDs.
	if err := runTrue(strings.NewReader("")); err != nil {
		t.Fatalf("warmup failed: %v", err)
	}
	countFD := func() int {
		entries, _ := os.ReadDir("/dev/fd")
		return len(entries)
	}
	before := countFD()

	var writers []*io.PipeWriter
	defer func() {
		for _, w := range writers {
			_ = w.Close()
		}
	}()
	for range 6 {
		r, w := io.Pipe()
		writers = append(writers, w)
		if err := runTrue(r); err != nil {
			t.Fatalf("runTrue with unread io.Pipe failed: %v", err)
		}
	}
	time.Sleep(30 * time.Millisecond)
	after := countFD()
	if after > before+1 {
		t.Fatalf("stdin writer FDs leaked after Wait+Release: before=%d after=%d", before, after)
	}

	r, w := io.Pipe()
	readErr := errors.New("r8-input-read-failed")
	_ = w.CloseWithError(readErr)
	if got := runTrue(r); !errors.Is(got, readErr) {
		t.Fatalf("expected Wait to surface stdin read error %v, got %v", readErr, got)
	}
}

// TestR8P2_3_NulByteInPathArgOrEnvReturnsForkExecPathErrorEINVAL verifies Codex
// R8 P2-3: NUL bytes in Path, Args, or Env consistently fail before spawning
// with a fork/exec *os.PathError wrapping syscall.EINVAL.
func TestR8P2_3_NulByteInPathArgOrEnvReturnsForkExecPathErrorEINVAL(t *testing.T) {
	cases := []struct {
		name string
		make func() *exec.Cmd
	}{
		{
			name: "nul_in_path",
			make: func() *exec.Cmd {
				c := exec.Command("/usr/bin/true\x00bad")
				c.Env = r6EnvSlice("r8-p2-3-path")
				return c
			},
		},
		{
			name: "nul_in_arg",
			make: func() *exec.Cmd {
				c := exec.Command("/usr/bin/true", "bad\x00arg")
				c.Env = r6EnvSlice("r8-p2-3-arg")
				return c
			},
		},
		{
			name: "nul_in_tracked_env",
			make: func() *exec.Cmd {
				c := exec.Command("/usr/bin/true")
				c.Env = append(r6EnvSlice("r8-p2-3-env"), "BAD=A\x00B")
				return c
			},
		},
		{
			name: "nul_in_untracked_env",
			make: func() *exec.Cmd {
				c := exec.Command("/usr/bin/true")
				c.Env = []string{"BAD=A\x00B"}
				return c
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cmd := tc.make()
			err := Start(cmd)
			var pathErr *os.PathError
			if !errors.Is(err, syscall.EINVAL) || !errors.As(err, &pathErr) || pathErr.Op != "fork/exec" {
				t.Fatalf("%s: expected fork/exec *os.PathError wrapping EINVAL, got %T (%v)", tc.name, err, err)
			}
			if cmd.Process != nil || cmd.ProcessState != nil {
				t.Fatalf("%s: expected nil Process/ProcessState on NUL error", tc.name)
			}
			if _, leaked := launches.Load(cmd); leaked {
				t.Fatalf("%s: leaked ownership lease", tc.name)
			}
		})
	}
}

// TestR8P2_4_RecycledActualDarwinCookieNeverRetiresLiveBirth verifies Codex R8
// P2-4: when slot 0 recycles to slot 0 across two real registrations of the
// same live process after two clean drains, replaying the actual retired cookie
// pointer never retires the live watch.
func TestR8P2_4_RecycledActualDarwinCookieNeverRetiresLiveBirth(t *testing.T) {
	cmd := exec.Command("/bin/sleep", "10")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	}()
	pid := cmd.Process.Pid
	tok := lookupOwnedRootStartTokenPlatform(pid)

	w := newDarwinKqueueWatcher()
	defer closeDarwinWatcherForTest(w)()

	reg := func(name string) *ownership {
		g := newLaunchGuardState()
		l := &ownership{started: true}
		w.register(l, 0, pid, tok, LineageTags{LaunchID: name, OperationID: name}, g)
		if g.hasObservationGap() {
			t.Fatalf("register(%s) unexpected gap: %v", name, g.gapReason.Load())
		}
		return l
	}

	l1 := reg("first")
	w.mu.Lock()
	oldEntry := w.byPID[pid]
	for i := 1; i < len(darwinWatchUdataSlab); i++ {
		if _, _, err := w.allocUdataLocked(); err != nil {
			w.mu.Unlock()
			t.Fatalf("allocUdataLocked(%d): %v", i, err)
		}
	}
	w.mu.Unlock()

	w.unregister(l1)
	w.mu.Lock()
	_, _, errBeforeTwoDrains := w.allocUdataLocked()
	w.mu.Unlock()
	if !errors.Is(errBeforeTwoDrains, errDarwinUdataExhausted) {
		t.Fatalf("expected one-drain quarantine to hold slot 0, got %v", errBeforeTwoDrains)
	}

	// Second clean drain matures slot 0 for reuse.
	w.syncBarrier(newLaunchGuardState())

	l2 := reg("second")
	defer w.unregister(l2)
	w.mu.Lock()
	freshEntry := w.byPID[pid]
	w.mu.Unlock()
	if freshEntry == nil || freshEntry == oldEntry || freshEntry.udata != oldEntry.udata {
		t.Fatalf("expected actual slot 0 reuse: old=%v fresh=%v", oldEntry, freshEntry)
	}

	// Replay NOTE_EXIT with the actual retired cookie pointer while (pid, tok) is live.
	w.handleEvents([]unix.Kevent_t{{
		Ident:  uint64(pid),
		Filter: unix.EVFILT_PROC,
		Fflags: unix.NOTE_EXIT,
		Udata:  oldEntry.udata,
	}})

	w.mu.Lock()
	retained := w.byPID[pid] == freshEntry
	w.mu.Unlock()
	if !retained {
		t.Fatal("replayed recycled-cookie NOTE_EXIT retired live watch")
	}
}
