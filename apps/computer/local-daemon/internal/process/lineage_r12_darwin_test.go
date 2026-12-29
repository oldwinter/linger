//go:build darwin

package process

import (
	"fmt"
	"os"
	"os/exec"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// TestR12F2_UnverifiedIntermediateParentCannotRestoreExitedRootOrBridgeTree
// verifies Codex R12 #1 (F2):
//  1. When root R has exited and R -> old P is verified, an unverified PGID
//     member C (missing verified parent edge to P) with a verified child D
//     cannot resurrect R or pin any synthetic birth.
//  2. Even when R is alive and R -> P is verified and pinned, stripping C's
//     unverified launch PPID prevents ordinary tree expansion from reconnecting
//     C or D onto P.
//  3. Control: a genuinely verified two-hop chain R -> P -> C -> D with exited
//     root still pins P, C, and D cleanly.
func TestR12F2_UnverifiedIntermediateParentCannotRestoreExitedRootOrBridgeTree(t *testing.T) {
	const (
		r = 950101
		p = 950102
		c = 950103
		d = 950104
	)
	makeInfo := func(id, ppid int) lineageProcessInfo {
		return lineageProcessInfo{
			PID:           id,
			PPID:          ppid,
			PGID:          r,
			Name:          "test",
			StartToken:    fmt.Sprintf("%d.000000", id),
			EnvReadFailed: true,
		}
	}

	t.Run("exited_root_two_hop_unverified_middle_pins_nothing", func(t *testing.T) {
		for _, edge := range []bool{false, true} {
			w := newDarwinKqueueWatcher()
			w.store = &lineageRegistryStore{
				dir:     t.TempDir(),
				entries: make(map[string]lineageRegistryEntry),
				probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
			}
			w.inspectBasicProcFn = func(int, bool) (lineageProcessInfo, bool) {
				return lineageProcessInfo{}, false
			}
			anchors := map[int]lineageProcessInfo{
				r: makeInfo(r, 1),
				p: makeInfo(p, r),
				c: makeInfo(c, p),
				d: makeInfo(d, c),
			}
			wl := &darwinWatchedLaunch{
				lease:       &ownership{rootExited: true},
				guard:       newLaunchGuardState(),
				rootPID:     r,
				rootToken:   anchors[r].StartToken,
				pgid:        r,
				watchedInfo: anchors,
				entries:     make(map[int]*darwinWatchedPID),
				tags: LineageTags{
					OperationID:    "op-r12-f2-exited",
					LaunchID:       "launch-r12-f2-exited",
					DaemonPID:      os.Getpid(),
					DaemonInstance: CurrentDaemonInstanceID(),
				},
			}
			for id, a := range anchors {
				e := &darwinWatchedPID{pid: id, wl: wl, token: a.StartToken}
				if id == p || id == d {
					e.parentPID = a.PPID
					e.parentToken = anchors[a.PPID].StartToken
				}
				wl.entries[id] = e
			}
			w.commitDiscovered(wl, nil, []darwinCapturedChild{
				{info: anchors[c]},
				{info: anchors[d], parentPID: c, parentToken: anchors[c].StartToken, verifiedParentEdge: edge},
			}, 0)
			if entries := w.store.snapshotEntries(); len(entries) != 0 {
				t.Fatalf("edge=%v: unverified middle link resurrected exited root and pinned %+v", edge, entries)
			}
		}
	})

	t.Run("live_root_and_sibling_cannot_reconnect_unverified_ppid", func(t *testing.T) {
		w := newDarwinKqueueWatcher()
		w.store = &lineageRegistryStore{
			dir:     t.TempDir(),
			entries: make(map[string]lineageRegistryEntry),
			probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
		}
		anchors := map[int]lineageProcessInfo{
			r: makeInfo(r, 1),
			p: makeInfo(p, r),
			c: makeInfo(c, p),
			d: makeInfo(d, c),
		}
		w.inspectBasicProcFn = func(pid int, _ bool) (lineageProcessInfo, bool) {
			info, ok := anchors[pid]
			return info, ok
		}
		wl := &darwinWatchedLaunch{
			lease:       &ownership{rootExited: false},
			guard:       newLaunchGuardState(),
			rootPID:     r,
			rootToken:   anchors[r].StartToken,
			pgid:        r,
			watchedInfo: anchors,
			entries:     make(map[int]*darwinWatchedPID),
			tags: LineageTags{
				OperationID:    "op-r12-f2-live",
				LaunchID:       "launch-r12-f2-live",
				DaemonPID:      os.Getpid(),
				DaemonInstance: CurrentDaemonInstanceID(),
			},
		}
		for id, a := range anchors {
			e := &darwinWatchedPID{pid: id, wl: wl, token: a.StartToken}
			if id == p || id == d {
				e.parentPID = a.PPID
				e.parentToken = anchors[a.PPID].StartToken
			}
			wl.entries[id] = e
		}
		w.commitDiscovered(wl, nil, []darwinCapturedChild{
			{info: anchors[c]},
			{info: anchors[d], parentPID: c, parentToken: anchors[c].StartToken, verifiedParentEdge: true},
		}, 0)
		for _, entry := range w.store.snapshotEntries() {
			if entry.PID == c || entry.PID == d {
				t.Fatalf("unverified PGID child %d bridged onto live verified parent P", entry.PID)
			}
		}
	})

	t.Run("verified_two_hop_control_pins_descendants", func(t *testing.T) {
		w := newDarwinKqueueWatcher()
		w.store = &lineageRegistryStore{
			dir:     t.TempDir(),
			entries: make(map[string]lineageRegistryEntry),
			probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
		}
		w.inspectBasicProcFn = func(int, bool) (lineageProcessInfo, bool) {
			return lineageProcessInfo{}, false
		}
		anchors := map[int]lineageProcessInfo{
			r: makeInfo(r, 1),
			p: makeInfo(p, r),
			c: makeInfo(c, p),
			d: makeInfo(d, c),
		}
		wl := &darwinWatchedLaunch{
			lease:       &ownership{rootExited: true},
			guard:       newLaunchGuardState(),
			rootPID:     r,
			rootToken:   anchors[r].StartToken,
			pgid:        r,
			watchedInfo: anchors,
			entries:     make(map[int]*darwinWatchedPID),
			tags: LineageTags{
				OperationID:    "op-r12-f2-ctrl",
				LaunchID:       "launch-r12-f2-ctrl",
				DaemonPID:      os.Getpid(),
				DaemonInstance: CurrentDaemonInstanceID(),
			},
		}
		for id, a := range anchors {
			e := &darwinWatchedPID{pid: id, wl: wl, token: a.StartToken}
			if id != r {
				e.parentPID = a.PPID
				e.parentToken = anchors[a.PPID].StartToken
			}
			wl.entries[id] = e
		}
		w.commitDiscovered(wl, []darwinCapturedChild{
			{info: anchors[d], parentPID: c, parentToken: anchors[c].StartToken, verifiedParentEdge: true},
		}, nil, 0)
		pinned := make(map[int]bool)
		for _, entry := range w.store.snapshotEntries() {
			pinned[entry.PID] = true
		}
		if !pinned[d] {
			t.Fatalf("verified two-hop control failed to pin descendant D; pinned=%v", pinned)
		}
	})
}

// TestR12F3_NormalWatchRetirementChurnDoesNotAdvanceGlobalRevocationWatermark
// verifies Codex R12 #3 (F3): retiring 513+ unrelated watches through normal
// pruneExitSamplesForEntries drops their stored proofs without polluting
// revokedParentProofs or advancing exitRevokedAllUpToGen, keeping an untouched
// long-lived generation-1 parent watch valid for staged reconciliation.
func TestR12F3_NormalWatchRetirementChurnDoesNotAdvanceGlobalRevocationWatermark(t *testing.T) {
	w := newDarwinKqueueWatcher()
	guard := newLaunchGuardState()
	wl := &darwinWatchedLaunch{
		guard:   guard,
		entries: make(map[int]*darwinWatchedPID),
	}
	w.launches[&ownership{}] = wl
	watch := &darwinWatchedPID{
		wl:                     wl,
		pid:                    500,
		startAbs:               500,
		exitWatchGen:           1,
		exitWatchActive:        true,
		stagedPending:          true,
		stagedElapsed:          100,
		unmeasuredWatchedExits: 1,
	}
	wl.entries[watch.pid] = watch
	w.exitWatchMeta[watch.pid] = &darwinExitWatchMeta{
		pid:      500,
		startAbs: 500,
		admitGen: 1,
	}

	// Seed a stored proof belonging to one of the retiring launches to verify
	// normal retirement still strips retiring proofs while keeping active ones.
	w.exitSamples[darwinExitSampleKey{pid: 2001, startAbs: 2001}] = darwinExitSample{
		hasProvenParentElapsed: true,
		provenParentPID:        1001,
		provenParentStartAbs:   1001,
		provenParentAdmitGen:   2,
		provenParentElapsed:    55,
	}

	for i := 1; i <= 520; i++ {
		pid := 1000 + i
		w.exitAdmitGen = uint64(i + 1)
		w.pruneExitSamplesForEntries(map[int]*darwinWatchedPID{
			pid: {pid: pid, startAbs: uint64(pid), exitWatchGen: w.exitAdmitGen},
		})
	}

	if _, stillPresent := w.exitSamples[darwinExitSampleKey{pid: 2001, startAbs: 2001}]; stillPresent {
		t.Fatal("retired parent proof was not stripped from exitSamples")
	}
	if len(w.revokedParentProofs) != 0 {
		t.Fatalf("normal retirements polluted revokedParentProofs: len=%d", len(w.revokedParentProofs))
	}
	if w.exitRevokedAllUpToGen != 0 {
		t.Fatalf("normal retirements advanced global watermark to %d", w.exitRevokedAllUpToGen)
	}
	if w.isParentProofInvalidated(500, 500, 1) {
		t.Fatal("untouched active generation-1 parent watch was falsely invalidated")
	}

	w.commitStagedReconciles()
	if guard.hasObservationGap() {
		t.Fatalf("untouched active watch got spurious gap after retirement churn: %v", guard.gapReason.Load())
	}
	if watch.accountedChildElapsed != 100 || watch.stagedPending {
		t.Fatalf("expected staged reconciliation to commit cleanly, got accounted=%d staged=%v", watch.accountedChildElapsed, watch.stagedPending)
	}
}

// TestR12F4_Step3ExhaustionDoesNotAcknowledgeSyncBeforeTailSampled verifies
// Codex R12 #4 (F4): when Step 3 hits its 16-pass drain limit (544 user events
// queued ahead of a real NOTE_EXIT tail), syncExitSampler waiters are NOT
// closed early; the next cycle samples the queued NOTE_EXIT and recovers exact
// zombie rusage before acknowledging sync.
func TestR12F4_Step3ExhaustionDoesNotAcknowledgeSyncBeforeTailSampled(t *testing.T) {
	w, resume := setupIsolatedDarwinWatcherForR9Test(t)
	defer closeDarwinWatcherForTest(w)()
	defer resume()

	c := exec.Command("/bin/cat")
	in, err := c.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = in.Close()
		_ = c.Wait()
	}()
	pid := c.Process.Pid
	ru, ok, _ := darwinProcRusage(pid)
	if !ok {
		t.Fatal("missing rusage for live cat child")
	}

	apply := func(changes []unix.Kevent_t) {
		t.Helper()
		if _, err := keventRetryEINTR(w.exitKQ, changes, nil, nil); err != nil {
			t.Fatalf("kevent apply failed: %v", err)
		}
	}
	apply([]unix.Kevent_t{{
		Ident:  uint64(pid),
		Filter: unix.EVFILT_PROC,
		Flags:  unix.EV_ADD | unix.EV_CLEAR,
		Fflags: unix.NOTE_EXIT,
	}})
	w.exitAdmitGen = 1
	w.pendingExitMeta = append(w.pendingExitMeta, &darwinExitWatchMeta{
		pid:      pid,
		startAbs: ru.ProcStartAbstime,
		admitGen: 1,
	})

	var regs, trigs []unix.Kevent_t
	for i := range 32 * 17 {
		id := uint64(46000 + i)
		regs = append(regs, unix.Kevent_t{Ident: id, Filter: unix.EVFILT_USER, Flags: unix.EV_ADD | unix.EV_CLEAR})
		trigs = append(trigs, unix.Kevent_t{Ident: id, Filter: unix.EVFILT_USER, Fflags: unix.NOTE_TRIGGER})
	}
	apply(regs)
	apply(trigs)

	_ = in.Close()
	for range 1000 {
		if z, zOK, _ := darwinProcRusage(pid); zOK && z.ProcExitAbstime > 0 {
			break
		}
		time.Sleep(time.Millisecond)
	}
	if z, zOK, _ := darwinProcRusage(pid); !zOK || z.ProcExitAbstime == 0 {
		t.Fatal("cat child did not become zombie")
	}

	done := make(chan struct{})
	w.exitSyncSeq = 1
	w.exitSyncWaiters = append(w.exitSyncWaiters, darwinExitSyncWaiter{seq: 1, done: done})
	apply([]unix.Kevent_t{{Ident: darwinExitMetaWakeIdent, Filter: unix.EVFILT_USER, Fflags: unix.NOTE_TRIGGER}})

	premature := make(chan bool, 1)
	hook := func(p int) {
		if p == pid {
			select {
			case <-done:
				premature <- true
			default:
				premature <- false
			}
		}
	}
	w.onBeforeFastExitSample.Store(&hook)
	defer w.onBeforeFastExitSample.Store(nil)
	resume()

	select {
	case early := <-premature:
		if early {
			t.Fatal("syncExitSampler waiter closed before Step 3 tail NOTE_EXIT was sampled")
		}
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("syncExitSampler waiter never closed after tail NOTE_EXIT was sampled")
		}
		s, got := w.takeExitSample(pid, ru.ProcStartAbstime)
		if !got || !s.hasExactChild {
			t.Fatalf("expected exact zombie sample after tail drain, got ok=%v exact=%v", got, s.hasExactChild)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Step 3 tail NOTE_EXIT was never observed")
	}
}

// TestR12BarrierRecheck_SlowPostRusageBatchWithEmptyTailDoesNotMarkFloodGap
// verifies Codex R12 #7: when checkLiveRusageOnBarrier triggers the post-empty
// pn > 0 recheck and that single batch exceeds darwinMaxBarrierDrainDuration
// while leaving kq empty, the loop performs one final zero-timeout probe and
// commits cleanly without falsely marking a continuous event flood gap.
func TestR12BarrierRecheck_SlowPostRusageBatchWithEmptyTailDoesNotMarkFloodGap(t *testing.T) {
	w, resume := setupIsolatedDarwinWatcherForR9Test(t)
	defer closeDarwinWatcherForTest(w)()
	resume()

	if err := exec.Command("/usr/bin/true").Run(); err != nil {
		t.Fatal(err)
	}
	pid := os.Getpid()
	ru, ok, _ := darwinProcRusage(pid)
	if !ok || ru.ChildElapsedAbstime == 0 {
		t.Fatal("expected non-zero child rusage after /usr/bin/true")
	}

	guard := newLaunchGuardState()
	wl := &darwinWatchedLaunch{
		guard:   guard,
		entries: map[int]*darwinWatchedPID{},
	}
	ent := &darwinWatchedPID{
		wl:              wl,
		pid:             pid,
		startAbs:        ru.ProcStartAbstime,
		exitWatchGen:    1,
		exitWatchActive: true,
		stagedPending:   true,
	}
	wl.entries[pid] = ent
	w.mu.Lock()
	w.launches[&ownership{}] = wl
	w.mu.Unlock()

	entered := make(chan struct{})
	var calls atomic.Int32
	hook := func() {
		switch calls.Add(1) {
		case 1:
			close(entered)
		case 2:
			w.mu.Lock()
			ent.accountedChildElapsed = ru.ChildElapsedAbstime
			w.mu.Unlock()
			time.Sleep(darwinMaxBarrierDrainDuration + 15*time.Millisecond)
		}
	}
	w.onBeforeHandleEvents.Store(&hook)
	defer w.onBeforeHandleEvents.Store(nil)

	w.exitSamplesMu.Lock()
	done := make(chan struct{})
	go func() {
		w.syncBarrier(guard)
		close(done)
	}()
	<-entered
	// Wait until loop() enters commitStagedReconciles (holding w.mu and
	// blocking on w.exitSamplesMu) after the initial dn == 0 drain.
	reached := false
	for range 200 {
		if !w.mu.TryLock() {
			reached = true
			break
		}
		w.mu.Unlock()
		time.Sleep(time.Millisecond)
	}
	if !reached {
		w.exitSamplesMu.Unlock()
		<-done
		t.Fatal("barrier drain did not reach staged commit")
	}
	_, err := keventRetryEINTR(w.kq, []unix.Kevent_t{{
		Ident:  darwinBarrierUserIdent,
		Filter: unix.EVFILT_USER,
		Fflags: unix.NOTE_TRIGGER,
	}}, nil, nil)
	w.exitSamplesMu.Unlock()
	if err != nil {
		<-done
		t.Fatal(err)
	}
	<-done

	if calls.Load() != 2 {
		t.Fatalf("expected 2 handleEvents calls, got %d", calls.Load())
	}
	if guard.hasObservationGap() {
		t.Fatalf("single slow post-rusage recheck batch with empty tail falsely marked gap: %v", guard.gapReason.Load())
	}
}
