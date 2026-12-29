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

// TestR11F1_ReapBetweenParentRusageAndChildEnumDeniesPromotion verifies Codex
// R11 F1:
//   - reap_between_probes: if an unobserved child H is reaped by parent between
//     Step 5's first parent rusage read and child enumeration, the second live
//     parent rusage verification after child enumeration catches the delta and
//     denies promotion (Run returns ErrCleanupUnconfirmed, zero silent escapes).
//   - delayed_creation_control: an ordinary delayed creation notification with
//     no hidden reap passes both rusage reads, promotes child A, and Run returns nil.
func TestR11F1_ReapBetweenParentRusageAndChildEnumDeniesPromotion(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not found")
	}

	script := `
import os, sys, time
d = sys.argv[1]
mode = sys.argv[2]
def note(name, val):
    with open(os.path.join(d, name), 'w') as f:
        f.write(str(val))
def wait_file(name):
    p = os.path.join(d, name)
    while not os.path.exists(p):
        time.sleep(0.0005)
note('root', os.getpid())
wait_file('go')
a = os.fork()
if a == 0:
    wait_file('exitA')
    os._exit(0)
note('a', a)
wait_file('afterA')
if mode == 'reap_between_probes':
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
    note('h', h)
    # Wait for H to become a zombie WITHOUT reaping yet so Step 5's first
    # parent rusage read still matches baseline 0.
    wait_file('reapH')
    os.waitpid(h, 0)
    note('hReaped', 1)
wait_file('reapA')
os.waitpid(a, 0)
note('aReaped', 1)
b = os.fork()
if b == 0:
    note('b', os.getpid())
    time.sleep(0.18)
    os._exit(0)
os.waitpid(b, 0)
time.sleep(0.08)
`

	for _, mode := range []string{"reap_between_probes", "delayed_creation_control"} {
		t.Run(mode, func(t *testing.T) {
			old := sharedDarwinWatcher
			w, resume := setupIsolatedDarwinWatcherForR9Test(t)
			sharedDarwinWatcher = w
			defer func() { sharedDarwinWatcher = old }()
			defer closeDarwinWatcherForTest(w)()
			defer resume()

			dir := t.TempDir()
			ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, py, "-c", script, dir, mode)
			cmd.Env = r6EnvSlice("r11-f1-" + mode)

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
			var joinOnce sync.Once
			var runErr error
			joinRun := func() error {
				joinOnce.Do(func() { runErr = <-done })
				return runErr
			}
			go func() { done <- Run(ctx, cmd, 250*time.Millisecond) }()
			defer func() {
				cancel()
				_ = joinRun()
				if gPID := getInt("g"); gPID > 1 {
					if tok := r4TrackCleanupPID(t, gPID); tok != "" && verifyProcessIdentity(gPID, tok) {
						_ = syscall.Kill(gPID, syscall.SIGKILL)
					}
				}
			}()

			if !until(func() bool { return getInt("root") > 1 }) {
				t.Fatal("root never started")
			}
			rootPID := getInt("root")
			// Admit root cleanly first so parent exitKQ watch is active.
			resume()
			w.syncExitSampler(200 * time.Millisecond)

			// Arm Step 5 hook BEFORE forking child A so it always fires RIGHT
			// between the first parent rusage read and child enumeration.
			var hookHit atomic.Bool
			var hookErr atomic.Value
			var beforeOnce sync.Once
			beforeChilds := func(parentPID, childPID int) {
				if parentPID != rootPID || childPID == rootPID {
					return
				}
				beforeOnce.Do(func() {
					hookHit.Store(true)
					if mode == "reap_between_probes" {
						// Hold main loop so H is never discovered by w.loop,
						// create H -> setsid G, wait until H is zombie, and
						// reap H right here between pRU and child enumeration!
						holdMain := make(chan struct{})
						var mainOnce sync.Once
						mh := func() { mainOnce.Do(func() { <-holdMain }) }
						w.onBeforeHandleEvents.Store(&mh)
						defer func() {
							w.onBeforeHandleEvents.Store(nil)
							close(holdMain)
						}()
						touch("afterA")
						if !until(func() bool { return getInt("h") > 1 && getInt("g") > 1 }) {
							hookErr.Store("H or G never started")
							return
						}
						hPID := getInt("h")
						if !until(func() bool {
							ru, ok, _ := darwinProcRusage(hPID)
							return ok && ru.ProcExitAbstime > 0
						}) {
							hookErr.Store("H never reached zombie")
							return
						}
						touch("reapH")
						if !until(func() bool { return getInt("hReaped") == 1 }) {
							hookErr.Store("H never reaped")
							return
						}
					}
				})
			}
			w.onBeforeAdmissionChilds.Store(&beforeChilds)
			defer w.onBeforeAdmissionChilds.Store(nil)

			touch("go")
			if !until(func() bool {
				a := getInt("a")
				if a <= 1 {
					return false
				}
				w.mu.Lock()
				defer w.mu.Unlock()
				return w.byPID[a] != nil
			}) {
				t.Fatal("child A never attached")
			}
			aPID := getInt("a")

			// Wait for child A's Step 5 admission cycle to finish.
			w.syncExitSampler(2 * time.Second)
			if mode == "delayed_creation_control" {
				touch("afterA")
			}

			w.exitSamplesMu.Lock()
			ch := w.exitWatchMeta[aPID]
			eligible := ch != nil && ch.proofEligible
			w.exitSamplesMu.Unlock()

			if !hookHit.Load() {
				t.Fatalf("mode=%s: expected onBeforeAdmissionChilds hook to fire for child A", mode)
			}
			if v := hookErr.Load(); v != nil {
				t.Fatalf("mode=%s: hook error: %v", mode, v)
			}

			if mode == "reap_between_probes" {
				if eligible {
					t.Fatal("reap_between_probes: child A MUST NOT be promoted to proofEligible when H was reaped between rusage read and child enum")
				}
			} else {
				if !eligible {
					t.Fatal("delayed_creation_control: child A should be promoted to proofEligible when no hidden reap occurred")
				}
			}

			touch("exitA")
			touch("reapA")
			gotErr := joinRun()
			if mode == "reap_between_probes" {
				if !errors.Is(gotErr, ErrCleanupUnconfirmed) {
					t.Fatalf("reap_between_probes: expected ErrCleanupUnconfirmed, got %v", gotErr)
				}
			} else if gotErr != nil {
				t.Fatalf("delayed_creation_control: unexpected error: %v", gotErr)
			}
		})
	}
}

// TestR11F2_ReusedNonRootParentPIDNeverCreditsReplacementChild verifies Codex
// R11 F2: when a watched non-root parent P has an old exact exit rusage sample
// and its numeric PID is reused by a replacement process P' with a child C',
// neither direct discovery nor PGID discovery may attribute C' to old P via
// cached tokens, and handleEvents preserves the observation gap for old P's fork.
func TestR11F2_ReusedNonRootParentPIDNeverCreditsReplacementChild(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not found")
	}
	dir := t.TempDir()
	// Spawn a real replacement parent P' with a real child C' in the same PGID
	// so real kernel darwinListPIDs(PROC_PPID_ONLY, P') and darwinListPIDs(PROC_PGRP_ONLY, pgid)
	// return C' live!
	script := `
import os, sys, time
d = sys.argv[1]
c = os.fork()
if c == 0:
    with open(os.path.join(d, 'c'), 'w') as f:
        f.write(str(os.getpid()))
    time.sleep(10)
    os._exit(0)
with open(os.path.join(d, 'p'), 'w') as f:
    f.write(str(os.getpid()))
time.sleep(10)
`
	cmd := exec.Command(py, "-c", script, dir)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if cmd.Process != nil {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		_ = cmd.Wait()
	}()

	getInt := func(name string) int {
		b, _ := os.ReadFile(filepath.Join(dir, name))
		v, _ := strconv.Atoi(strings.TrimSpace(string(b)))
		return v
	}
	for range 2000 {
		if getInt("p") > 1 && getInt("c") > 1 {
			break
		}
		time.Sleep(time.Millisecond)
	}
	reusedPID := getInt("p")
	childPID := getInt("c")
	if reusedPID <= 1 || childPID <= 1 {
		t.Fatalf("fixture failed to start p=%d c=%d", reusedPID, childPID)
	}
	realP, okP := inspectDarwinBasicProc(reusedPID, false)
	realC, okC := inspectDarwinBasicProc(childPID, false)
	if !okP || !okC || realC.PPID != reusedPID || realC.PGID != reusedPID {
		t.Fatalf("unexpected fixture proc state: okP=%v okC=%v p=%+v c=%+v", okP, okC, realP, realC)
	}

	// Build an isolated watcher where wl watches a fake OLD birth of reusedPID
	// (distinct oldStartToken != realP.StartToken) with a saved old exact exit
	// rusage sample in w.exitSamples, and same PGID == reusedPID so BOTH direct
	// discovery AND PGID discovery see realC reporting PPID == reusedPID.
	w := newDarwinKqueueWatcher()
	kq, kerr := unix.Kqueue()
	if kerr != nil {
		t.Fatal(kerr)
	}
	defer func() { _ = unix.Close(kq) }()
	w.kq = kq
	w.started = true

	guard := newLaunchGuardState()
	const (
		oldStartToken = "1000000000.000001"
		oldStartAbs   = uint64(123456789)
		rootPID       = 999999
		rootToken     = "1000000000.000000"
	)
	slot, udata, err := w.allocUdataLocked()
	if err != nil {
		t.Fatal(err)
	}
	lease := &ownership{
		started:          true,
		lineageTracked:   true,
		lineageRootPID:   rootPID,
		lineageRootToken: rootToken,
		lineageGuard:     guard,
	}
	wl := &darwinWatchedLaunch{
		watchToken:    1,
		lease:         lease,
		pgid:          reusedPID,
		rootPID:       rootPID,
		rootToken:     rootToken,
		tags:          LineageTags{OperationID: "op-r11-f2", LaunchID: "lid-r11-f2", DaemonInstance: CurrentDaemonInstanceID(), DaemonPID: os.Getpid()},
		guard:         guard,
		watchedTokens: map[int]string{rootPID: rootToken, reusedPID: oldStartToken},
		watchedInfo: map[int]lineageProcessInfo{
			reusedPID: {PID: reusedPID, PPID: rootPID, PGID: reusedPID, StartToken: oldStartToken},
		},
		entries: make(map[int]*darwinWatchedPID),
	}
	oldEntry := &darwinWatchedPID{
		wl:                    wl,
		pid:                   reusedPID,
		token:                 oldStartToken,
		parentPID:             rootPID,
		parentToken:           rootToken,
		udataSlot:             slot,
		udata:                 udata,
		startAbs:              oldStartAbs,
		accountedChildElapsed: 0,
		pendingExactReaps:     make(map[int]uint64),
	}
	wl.entries[reusedPID] = oldEntry
	w.launches[lease] = wl
	w.byPID[reusedPID] = oldEntry

	// Save a valid old exact exit rusage sample for oldStartAbs (as if
	// exitSampleLoop captured old P's zombie before P was reaped and reused).
	w.exitSamples[darwinExitSampleKey{pid: reusedPID, startAbs: oldStartAbs}] = darwinExitSample{
		ru: darwinRusageInfoV4{
			ProcStartAbstime:    oldStartAbs,
			ProcExitAbstime:     oldStartAbs + 5000,
			ChildElapsedAbstime: 0,
		},
		hasExactChild: true,
		recordedAt:    time.Now(),
	}

	// Deliver NOTE_FORK | NOTE_EXIT for old P. Because realP.StartToken != oldStartToken,
	// neither direct discovery nor PGID discovery may credit realC to oldEntry!
	w.handleEvents([]unix.Kevent_t{{
		Ident:  uint64(reusedPID),
		Filter: unix.EVFILT_PROC,
		Fflags: unix.NOTE_FORK | unix.NOTE_EXIT,
		Udata:  udata,
	}})

	if oldEntry.observedChildren != 0 {
		t.Fatalf("reused parent PID %d was wrongly credited observedChildren=%d from replacement child %d", reusedPID, oldEntry.observedChildren, childPID)
	}
	if !guard.hasObservationGap() {
		t.Fatal("expected observation gap when reused parent PID's replacement child cannot satisfy old birth's NOTE_FORK")
	}
}

// TestR11F3_SecondaryInvalidationAndSamplerStopRevokeStoredProof verifies Codex
// R11 F3:
//   - parent invalidation revokes already-stored parent proofs matching
//     (parentPID, parentStartAbs, parentAdmitGen) while preserving exact zombie evidence;
//   - stopping exitSampleLoop revokes stored parent proofs while preserving exact zombie evidence;
//   - failed required secondary EV_ADD (non-ESRCH) latches a guard gap unconditionally.
func TestR11F3_SecondaryInvalidationAndSamplerStopRevokeStoredProof(t *testing.T) {
	t.Run("invalidation_revokes_stored_parent_proof_preserves_exact", func(t *testing.T) {
		w := newDarwinKqueueWatcher()
		const (
			parentPID      = 41000
			parentStartAbs = uint64(900001)
			parentGen      = uint64(7)
			child1PID      = 41001
			child1StartAbs = uint64(900010)
			child2PID      = 41002
			child2StartAbs = uint64(900020)
		)
		now := time.Now()
		w.exitSamplesMu.Lock()
		w.exitAdmitGen = parentGen
		w.exitSamples[darwinExitSampleKey{pid: child1PID, startAbs: child1StartAbs}] = darwinExitSample{
			hasProvenParentElapsed: true,
			provenParentPID:        parentPID,
			provenParentStartAbs:   parentStartAbs,
			provenParentAdmitGen:   parentGen,
			provenParentElapsed:    55555,
			recordedAt:             now,
		}
		w.exitSamples[darwinExitSampleKey{pid: child2PID, startAbs: child2StartAbs}] = darwinExitSample{
			ru: darwinRusageInfoV4{
				ProcStartAbstime: child2StartAbs,
				ProcExitAbstime:  child2StartAbs + 4000,
			},
			hasExactChild:          true,
			hasProvenParentElapsed: true,
			provenParentPID:        parentPID,
			provenParentStartAbs:   parentStartAbs,
			provenParentAdmitGen:   parentGen,
			provenParentElapsed:    55555,
			recordedAt:             now,
		}
		// Trigger invalidation BEFORE Phase 1a calls takeExitSample.
		w.revokeParentProofsForKeyLocked(darwinParentWatchKey{
			pid:      parentPID,
			startAbs: parentStartAbs,
			admitGen: parentGen,
		})
		w.exitSamplesMu.Unlock()

		if s1, ok1 := w.takeExitSample(child1PID, child1StartAbs); ok1 || s1.hasProvenParentElapsed {
			t.Fatalf("expected parent-only proof to be revoked before consumption, got ok=%v sample=%+v", ok1, s1)
		}
		s2, ok2 := w.takeExitSample(child2PID, child2StartAbs)
		if !ok2 || !s2.hasExactChild || s2.hasProvenParentElapsed {
			t.Fatalf("expected exact zombie evidence preserved with parent proof stripped, got ok=%v sample=%+v", ok2, s2)
		}
	})

	t.Run("sampler_stop_revokes_stored_parent_proof_preserves_exact", func(t *testing.T) {
		w, resume := setupIsolatedDarwinWatcherForR9Test(t)
		defer closeDarwinWatcherForTest(w)()
		resume()
		w.syncExitSampler(100 * time.Millisecond)

		const (
			parentPID      = 42000
			parentStartAbs = uint64(800001)
			parentGen      = uint64(3)
			child1PID      = 42001
			child1StartAbs = uint64(800010)
			child2PID      = 42002
			child2StartAbs = uint64(800020)
		)
		now := time.Now()
		w.exitSamplesMu.Lock()
		w.exitAdmitGen = parentGen
		w.exitSamples[darwinExitSampleKey{pid: child1PID, startAbs: child1StartAbs}] = darwinExitSample{
			hasProvenParentElapsed: true,
			provenParentPID:        parentPID,
			provenParentStartAbs:   parentStartAbs,
			provenParentAdmitGen:   parentGen,
			provenParentElapsed:    44444,
			recordedAt:             now,
		}
		w.exitSamples[darwinExitSampleKey{pid: child2PID, startAbs: child2StartAbs}] = darwinExitSample{
			ru:                     darwinRusageInfoV4{ProcStartAbstime: child2StartAbs, ProcExitAbstime: child2StartAbs + 3000},
			hasExactChild:          true,
			hasProvenParentElapsed: true,
			provenParentPID:        parentPID,
			provenParentStartAbs:   parentStartAbs,
			provenParentAdmitGen:   parentGen,
			provenParentElapsed:    44444,
			recordedAt:             now,
		}
		w.exitSamplesMu.Unlock()

		// Stop exitSampleLoop before consumption.
		w.mu.Lock()
		ekq := w.exitKQ
		w.exitKQ = -1
		exitDone := w.exitLoopDone
		w.mu.Unlock()
		_ = unix.Close(ekq)
		<-exitDone

		if s1, ok1 := w.takeExitSample(child1PID, child1StartAbs); ok1 || s1.hasProvenParentElapsed {
			t.Fatalf("stopped sampler MUST reject stored parent proof, got ok=%v sample=%+v", ok1, s1)
		}
		s2, ok2 := w.takeExitSample(child2PID, child2StartAbs)
		if !ok2 || !s2.hasExactChild || s2.hasProvenParentElapsed {
			t.Fatalf("stopped sampler MUST preserve exact zombie evidence while stripping parent proof, got ok=%v sample=%+v", ok2, s2)
		}
	})

	t.Run("failed_required_secondary_ev_add_latches_gap_without_hidden_fork", func(t *testing.T) {
		old := sharedDarwinWatcher
		w, resume := setupIsolatedDarwinWatcherForR9Test(t)
		sharedDarwinWatcher = w
		defer func() { sharedDarwinWatcher = old }()
		defer closeDarwinWatcherForTest(w)()
		resume()

		goodFD := w.exitKQ
		w.mu.Lock()
		w.exitKQ = 1 << 28 // Forces EBADF on secondary EV_ADD.
		w.mu.Unlock()
		defer func() {
			w.mu.Lock()
			if w.exitKQ == 1<<28 {
				w.exitKQ = goodFD
			}
			w.mu.Unlock()
		}()

		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "/bin/sh", "-c", "/bin/sleep 0.03")
		cmd.Env = r6EnvSlice("r11-f3-fail-add")
		err := Run(ctx, cmd, 250*time.Millisecond)
		if !errors.Is(err, ErrCleanupUnconfirmed) {
			t.Fatalf("failed required secondary EV_ADD must unconditionally return ErrCleanupUnconfirmed even on benign command, got %v", err)
		}
	})
}

// TestR11F4_Step5PostDrainHandles512_513_544EventsWithoutDroppingTailExit
// verifies Codex R11 F4: across 512, 513 (first event of 17th batch), and 544
// (last event of 17th batch) queued events during Step 5's post-verification
// drain, ZERO events are dequeued-and-dropped and an observable tail child
// NOTE_EXIT is always processed and retired with its exact zombie rusage.
func TestR11F4_Step5PostDrainHandles512_513_544EventsWithoutDroppingTailExit(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not found")
	}

	for _, totalEvents := range []int{512, 513, 544} {
		t.Run("events_"+strconv.Itoa(totalEvents), func(t *testing.T) {
			w, resume := setupIsolatedDarwinWatcherForR9Test(t)
			defer closeDarwinWatcherForTest(w)()
			resume()
			w.syncExitSampler(200 * time.Millisecond)

			// Start a benign parent + child A for Step 5 admission, PLUS an
			// independent tail helper process T whose NOTE_EXIT we place at the
			// tail of the totalEvents burst (holding T unreaped as a zombie).
			tailCmd := exec.Command("/bin/cat")
			tailIn, err := tailCmd.StdinPipe()
			if err != nil {
				t.Fatal(err)
			}
			if err := tailCmd.Start(); err != nil {
				_ = tailIn.Close()
				t.Fatal(err)
			}
			defer func() {
				_ = tailIn.Close()
				_ = tailCmd.Wait()
			}()
			tailPID := tailCmd.Process.Pid
			tailRU, tailRUOK, _ := darwinProcRusage(tailPID)
			if !tailRUOK || tailRU.ProcStartAbstime == 0 {
				t.Fatalf("failed to read tail process rusage pid=%d", tailPID)
			}
			_, err = keventRetryEINTR(w.exitKQ, []unix.Kevent_t{{
				Ident:  uint64(tailPID),
				Filter: unix.EVFILT_PROC,
				Flags:  unix.EV_ADD | unix.EV_ENABLE | unix.EV_CLEAR,
				Fflags: unix.NOTE_FORK | unix.NOTE_EXIT,
			}}, nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			w.exitSamplesMu.Lock()
			w.exitWatchMeta[tailPID] = &darwinExitWatchMeta{
				pid:      tailPID,
				startAbs: tailRU.ProcStartAbstime,
				admitGen: 1,
			}
			w.exitSamplesMu.Unlock()

			// Register (totalEvents - 1) distinct EVFILT_USER idents on exitKQ
			// BEFORE pausing in Step 5 so triggering them + exiting tailPID
			// queues exactly totalEvents events for postN!
			const userIdentBase = uint64(10000)
			userCount := totalEvents - 1
			addChanges := make([]unix.Kevent_t, userCount)
			trigChanges := make([]unix.Kevent_t, userCount)
			for i := range userCount {
				addChanges[i] = unix.Kevent_t{
					Ident:  userIdentBase + uint64(i),
					Filter: unix.EVFILT_USER,
					Flags:  unix.EV_ADD | unix.EV_CLEAR,
				}
				trigChanges[i] = unix.Kevent_t{
					Ident:  userIdentBase + uint64(i),
					Filter: unix.EVFILT_USER,
					Fflags: unix.NOTE_TRIGGER,
				}
			}
			if _, err := keventRetryEINTR(w.exitKQ, addChanges, nil, nil); err != nil {
				t.Fatalf("register %d user events failed: %v", userCount, err)
			}

			// Start parent + child A so child A enters Step 5 postN!
			dir := t.TempDir()
			parentScript := `
import os, sys, time
d = sys.argv[1]
a = os.fork()
if a == 0:
    with open(os.path.join(d, 'a'), 'w') as f:
        f.write(str(os.getpid()))
    time.sleep(10)
    os._exit(0)
with open(os.path.join(d, 'root'), 'w') as f:
    f.write(str(os.getpid()))
time.sleep(10)
`
			pCmd := exec.Command(py, "-c", parentScript, dir)
			pCmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
			if err := pCmd.Start(); err != nil {
				t.Fatal(err)
			}
			defer func() {
				if pCmd.Process != nil {
					_ = syscall.Kill(-pCmd.Process.Pid, syscall.SIGKILL)
				}
				_ = pCmd.Wait()
			}()
			getInt := func(name string) int {
				b, _ := os.ReadFile(filepath.Join(dir, name))
				v, _ := strconv.Atoi(strings.TrimSpace(string(b)))
				return v
			}
			for range 2000 {
				if getInt("root") > 1 && getInt("a") > 1 {
					break
				}
				time.Sleep(time.Millisecond)
			}
			rootPID := getInt("root")
			aPID := getInt("a")
			if rootPID <= 1 || aPID <= 1 {
				t.Fatal("parent or child A failed to start")
			}

			rootRU, rootRUOK, _ := darwinProcRusage(rootPID)
			aRU, aRUOK, _ := darwinProcRusage(aPID)
			if !rootRUOK || !aRUOK {
				t.Fatal("failed to read parent/child rusage")
			}
			// Register parent on exitKQ and admit it.
			_, err = keventRetryEINTR(w.exitKQ, []unix.Kevent_t{{
				Ident:  uint64(rootPID),
				Filter: unix.EVFILT_PROC,
				Flags:  unix.EV_ADD | unix.EV_ENABLE | unix.EV_CLEAR,
				Fflags: unix.NOTE_FORK | unix.NOTE_EXIT,
			}}, nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			w.exitSamplesMu.Lock()
			w.exitAdmitGen++
			parentGen := w.exitAdmitGen
			w.exitWatchMeta[rootPID] = &darwinExitWatchMeta{
				pid:      rootPID,
				startAbs: rootRU.ProcStartAbstime,
				admitGen: parentGen,
			}
			w.exitSamplesMu.Unlock()

			// Arm onBeforeAdmissionPostPk hook so right before Step 5's postN
			// peek for child A, we fire all (totalEvents-1) EVFILT_USER events
			// and exit tailPID (unreaped zombie -> NOTE_EXIT queued at the tail!).
			var burstFired atomic.Bool
			var burstErr atomic.Value
			var once sync.Once
			postHook := func(parentPID, childPID int) {
				if parentPID != rootPID || childPID != aPID {
					return
				}
				once.Do(func() {
					if _, err := keventRetryEINTR(w.exitKQ, trigChanges, nil, nil); err != nil {
						burstErr.Store(err.Error())
						return
					}
					_ = tailIn.Close()
					// Wait for SZOMB via kern.proc.pid (set by XNU exit1() AFTER
					// posting NOTE_EXIT to kqueues, whereas ri_proc_exit_abstime
					// is stamped earlier during exit1()).
					for range 2000 {
						kp, kpErr := unix.SysctlKinfoProc("kern.proc.pid", tailPID)
						ru, ruOK, _ := darwinProcRusage(tailPID)
						if kpErr == nil && kp != nil && kp.Proc.P_stat == darwinProcZombie && ruOK && ru.ProcExitAbstime > 0 {
							break
						}
						time.Sleep(500 * time.Microsecond)
					}
					burstFired.Store(true)
				})
			}
			w.onBeforeAdmissionPostPk.Store(&postHook)
			defer w.onBeforeAdmissionPostPk.Store(nil)

			// Queue child A for Step 5 admission and wake exitSampleLoop.
			_, err = keventRetryEINTR(w.exitKQ, []unix.Kevent_t{{
				Ident:  uint64(aPID),
				Filter: unix.EVFILT_PROC,
				Flags:  unix.EV_ADD | unix.EV_ENABLE | unix.EV_CLEAR,
				Fflags: unix.NOTE_FORK | unix.NOTE_EXIT,
			}}, nil, nil)
			if err != nil {
				t.Fatal(err)
			}
			w.exitSamplesMu.Lock()
			w.exitAdmitGen++
			aGen := w.exitAdmitGen
			w.pendingExitMeta = append(w.pendingExitMeta, &darwinExitWatchMeta{
				pid:                     aPID,
				startAbs:                aRU.ProcStartAbstime,
				parentPID:               rootPID,
				parentStartAbs:          rootRU.ProcStartAbstime,
				admitGen:                aGen,
				parentAdmitGen:          parentGen,
				regVerifiedClean:        true,
				verifiedParentBaseline:  rootRU.ChildElapsedAbstime,
				verifiedParentChildUser: rootRU.ChildUserTime,
				verifiedParentChildSys:  rootRU.ChildSystemTime,
			})
			w.exitSamplesMu.Unlock()
			_, _ = keventRetryEINTR(w.exitKQ, []unix.Kevent_t{{
				Ident:  darwinExitMetaWakeIdent,
				Filter: unix.EVFILT_USER,
				Fflags: unix.NOTE_TRIGGER,
			}}, nil, nil)

			// Sync until exitSampleLoop has processed all queued batches
			// (including batch #17 for 513 and 544!).
			w.syncExitSampler(2 * time.Second)
			if !burstFired.Load() {
				t.Fatalf("totalEvents=%d: onBeforeAdmissionPostPk hook never fired", totalEvents)
			}
			if v := burstErr.Load(); v != nil {
				t.Fatalf("totalEvents=%d: burst trigger error: %v", totalEvents, v)
			}

			// Verify tailPID's NOTE_EXIT was NOT dropped: exitWatchMeta[tailPID]
			// must be retired and exact zombie rusage must be stored in exitSamples!
			w.exitSamplesMu.Lock()
			stillInMeta := w.exitWatchMeta[tailPID] != nil
			w.exitSamplesMu.Unlock()
			if stillInMeta {
				t.Fatalf("totalEvents=%d: tail NOTE_EXIT (pid=%d) was DROPPED (still present in exitWatchMeta)", totalEvents, tailPID)
			}
			sample, ok := w.takeExitSample(tailPID, tailRU.ProcStartAbstime)
			if !ok || !sample.hasExactChild || sample.ru.ProcExitAbstime == 0 {
				t.Fatalf("totalEvents=%d: tail NOTE_EXIT (pid=%d) exact rusage missing: ok=%v sample=%+v", totalEvents, tailPID, ok, sample)
			}
		})
	}
}

// TestR11F5_NewerWatchNeverLosesAdmissionWakeConsumedByEarlierPeek verifies
// Codex R11 F5: when watch G+1 is enqueued and triggers its user wake while
// watch G is mid-Step 5 (so G's post-verification peek consumes G+1's EVFILT_USER
// wake), Step 6 detects the remaining pending admission and retriggers the wake
// so G+1 is promptly admitted with proofEligible=true without waiting for exit.
func TestR11F5_NewerWatchNeverLosesAdmissionWakeConsumedByEarlierPeek(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not found")
	}

	w, resume := setupIsolatedDarwinWatcherForR9Test(t)
	defer closeDarwinWatcherForTest(w)()
	resume()
	w.syncExitSampler(200 * time.Millisecond)

	dir := t.TempDir()
	script := `
import os, sys, time
d = sys.argv[1]
def note(name, val):
    with open(os.path.join(d, name), 'w') as f:
        f.write(str(val))
a1 = os.fork()
if a1 == 0:
    note('a1', os.getpid())
    time.sleep(10)
    os._exit(0)
a2 = os.fork()
if a2 == 0:
    note('a2', os.getpid())
    time.sleep(10)
    os._exit(0)
note('root', os.getpid())
time.sleep(10)
`
	cmd := exec.Command(py, "-c", script, dir)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if cmd.Process != nil {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		_ = cmd.Wait()
	}()
	getInt := func(name string) int {
		b, _ := os.ReadFile(filepath.Join(dir, name))
		v, _ := strconv.Atoi(strings.TrimSpace(string(b)))
		return v
	}
	for range 2000 {
		if getInt("root") > 1 && getInt("a1") > 1 && getInt("a2") > 1 {
			break
		}
		time.Sleep(time.Millisecond)
	}
	rootPID, a1PID, a2PID := getInt("root"), getInt("a1"), getInt("a2")
	if rootPID <= 1 || a1PID <= 1 || a2PID <= 1 {
		t.Fatal("fixture processes failed to start")
	}
	rootRU, rOK, _ := darwinProcRusage(rootPID)
	a1RU, a1OK, _ := darwinProcRusage(a1PID)
	a2RU, a2OK, _ := darwinProcRusage(a2PID)
	if !rOK || !a1OK || !a2OK {
		t.Fatal("failed to read rusage")
	}

	// Register root, a1, and a2 on exitKQ.
	_, err = keventRetryEINTR(w.exitKQ, []unix.Kevent_t{
		{Ident: uint64(rootPID), Filter: unix.EVFILT_PROC, Flags: unix.EV_ADD | unix.EV_ENABLE | unix.EV_CLEAR, Fflags: unix.NOTE_FORK | unix.NOTE_EXIT},
		{Ident: uint64(a1PID), Filter: unix.EVFILT_PROC, Flags: unix.EV_ADD | unix.EV_ENABLE | unix.EV_CLEAR, Fflags: unix.NOTE_FORK | unix.NOTE_EXIT},
		{Ident: uint64(a2PID), Filter: unix.EVFILT_PROC, Flags: unix.EV_ADD | unix.EV_ENABLE | unix.EV_CLEAR, Fflags: unix.NOTE_FORK | unix.NOTE_EXIT},
	}, nil, nil)
	if err != nil {
		t.Fatal(err)
	}

	w.exitSamplesMu.Lock()
	w.exitAdmitGen++
	parentGen := w.exitAdmitGen
	w.exitWatchMeta[rootPID] = &darwinExitWatchMeta{
		pid:      rootPID,
		startAbs: rootRU.ProcStartAbstime,
		admitGen: parentGen,
	}
	// Pre-seed a2 as a known child in pendingExitMeta ONLY AFTER a1 passes
	// verifyParentAdmissionChildren — wait: verifyParentAdmissionChildren checks
	// that all live kids of root are known. So enqueue a2 with gen G+1 BEFORE
	// a1's postN peek (right inside onBeforeAdmissionPostPk, after a1's
	// verifyParentAdmissionChildren — or pre-seed a2 with gen G+1 while a1 is G).
	// Specifically: enqueue a1 (gen G) first, pause inside onBeforeAdmissionChilds
	// to enqueue a2 (gen G+1) and trigger darwinExitMetaWakeIdent! Then:
	//   1. verifyParentAdmissionChildren sees BOTH a1 and a2 in exitWatchMeta/pendingExitMeta!
	//   2. a1's postN peek CONSUMES a2's EVFILT_USER wake!
	//   3. Step 6 MUST detect pendingExitMeta still holds a2 (gen G+1 > G) and re-trigger wake!
	w.exitSamplesMu.Unlock()

	var enqueuedA2 atomic.Bool
	var once sync.Once
	childHook := func(parentPID, childPID int) {
		if parentPID != rootPID || childPID != a1PID {
			return
		}
		once.Do(func() {
			w.exitSamplesMu.Lock()
			w.exitAdmitGen++
			a2Gen := w.exitAdmitGen
			w.pendingExitMeta = append(w.pendingExitMeta, &darwinExitWatchMeta{
				pid:                     a2PID,
				startAbs:                a2RU.ProcStartAbstime,
				parentPID:               rootPID,
				parentStartAbs:          rootRU.ProcStartAbstime,
				admitGen:                a2Gen,
				parentAdmitGen:          parentGen,
				regVerifiedClean:        true,
				verifiedParentBaseline:  rootRU.ChildElapsedAbstime,
				verifiedParentChildUser: rootRU.ChildUserTime,
				verifiedParentChildSys:  rootRU.ChildSystemTime,
			})
			w.exitSamplesMu.Unlock()
			// Fire G+1's ONLY admission wake — which will be consumed by G's postN peek!
			_, _ = keventRetryEINTR(w.exitKQ, []unix.Kevent_t{{
				Ident:  darwinExitMetaWakeIdent,
				Filter: unix.EVFILT_USER,
				Fflags: unix.NOTE_TRIGGER,
			}}, nil, nil)
			enqueuedA2.Store(true)
		})
	}
	w.onBeforeAdmissionChilds.Store(&childHook)
	defer w.onBeforeAdmissionChilds.Store(nil)

	// Enqueue generation G (a1) and trigger its wake.
	w.exitSamplesMu.Lock()
	w.exitAdmitGen++
	a1Gen := w.exitAdmitGen
	w.pendingExitMeta = append(w.pendingExitMeta, &darwinExitWatchMeta{
		pid:                     a1PID,
		startAbs:                a1RU.ProcStartAbstime,
		parentPID:               rootPID,
		parentStartAbs:          rootRU.ProcStartAbstime,
		admitGen:                a1Gen,
		parentAdmitGen:          parentGen,
		regVerifiedClean:        true,
		verifiedParentBaseline:  rootRU.ChildElapsedAbstime,
		verifiedParentChildUser: rootRU.ChildUserTime,
		verifiedParentChildSys:  rootRU.ChildSystemTime,
	})
	w.exitSamplesMu.Unlock()
	_, _ = keventRetryEINTR(w.exitKQ, []unix.Kevent_t{{
		Ident:  darwinExitMetaWakeIdent,
		Filter: unix.EVFILT_USER,
		Fflags: unix.NOTE_TRIGGER,
	}}, nil, nil)

	// Do NOT call syncExitSampler and do NOT exit a2: verify a2 is admitted
	// autonomously (solely from Step 6's pending-admission retrigger)!
	admitted := false
	for range 500 {
		w.exitSamplesMu.Lock()
		m2 := w.exitWatchMeta[a2PID]
		if m2 != nil && m2.proofEligible {
			admitted = true
		}
		w.exitSamplesMu.Unlock()
		if admitted {
			break
		}
		time.Sleep(time.Millisecond)
	}
	if !enqueuedA2.Load() {
		t.Fatal("test hook did not enqueue generation G+1 during G's admission")
	}
	if !admitted {
		t.Fatal("generation G+1 (a2) lost its admission wake after G's peek consumed EVFILT_USER")
	}
}
