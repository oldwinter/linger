//go:build darwin

package process

import (
	"fmt"
	"os"
	"os/exec"
	"testing"
)

// TestR13P1A_UnwatchedCapturedParentCannotBridgeUnverifiedChild verifies Codex
// R13 P1-A sub-case 2: when a directly captured child P failed EV_ADD (so P is
// absent from watchedInfo and entries), an unverified C with raw C.PPID == P
// and its child D cannot bridge onto P through either the current batch or the
// live-refresh anchor path, while P itself is still pinned cleanly.
func TestR13P1A_UnwatchedCapturedParentCannotBridgeUnverifiedChild(t *testing.T) {
	const (
		r = 950211
		p = 950212
		c = 950213
		d = 950214
	)
	for _, current := range []bool{true, false} {
		t.Run(fmt.Sprintf("C_in_current_batch=%v", current), func(t *testing.T) {
			w := newDarwinKqueueWatcher()
			w.store = &lineageRegistryStore{
				dir:     t.TempDir(),
				entries: make(map[string]lineageRegistryEntry),
				probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
			}
			proc := func(id, par int) lineageProcessInfo {
				return lineageProcessInfo{
					PID:           id,
					PPID:          par,
					PGID:          r,
					Name:          "test",
					StartToken:    fmt.Sprintf("%d.000000", id),
					EnvReadFailed: true,
				}
			}
			root, par, child, leaf := proc(r, 1), proc(p, r), proc(c, p), proc(d, c)
			cachedChild := child
			cachedChild.PPID = 0
			w.inspectBasicProcFn = func(pid int, _ bool) (lineageProcessInfo, bool) {
				if pid == c {
					return child, true
				}
				if pid == r {
					return root, true
				}
				return lineageProcessInfo{}, false
			}
			g := newLaunchGuardState()
			g.markObservationGap("failed to watch child process")
			wl := &darwinWatchedLaunch{
				lease:       &ownership{},
				guard:       g,
				rootPID:     r,
				rootToken:   root.StartToken,
				pgid:        r,
				watchedInfo: map[int]lineageProcessInfo{r: root, c: cachedChild, d: leaf},
				entries:     make(map[int]*darwinWatchedPID),
				tags: LineageTags{
					OperationID:    "op-r13-p1a-unwatched",
					LaunchID:       "launch-r13-p1a-unwatched",
					DaemonPID:      os.Getpid(),
					DaemonInstance: CurrentDaemonInstanceID(),
				},
			}
			for id, a := range wl.watchedInfo {
				wl.entries[id] = &darwinWatchedPID{wl: wl, pid: id, token: a.StartToken}
			}
			wl.entries[d].parentPID = c
			wl.entries[d].parentToken = child.StartToken

			direct := []darwinCapturedChild{{info: par, parentPID: r, parentToken: root.StartToken, verifiedParentEdge: true}}
			var group []darwinCapturedChild
			if current {
				group = []darwinCapturedChild{
					{info: leaf, parentPID: c, parentToken: child.StartToken, verifiedParentEdge: true},
					{info: child},
				}
			}
			w.commitDiscovered(wl, direct, group, 0)
			pinned := make(map[int]bool)
			for _, e := range w.store.snapshotEntries() {
				pinned[e.PID] = true
			}
			if !pinned[p] {
				t.Fatalf("positive control directly captured P missing; pinned=%v", pinned)
			}
			if pinned[c] || pinned[d] {
				t.Fatalf("unverified C.PPID bridged through unwatched captured P; pinned=%v", pinned)
			}
		})
	}
}

// TestR13P1A_PGIDOnlyChildCannotInheritStaleParentIdentity verifies Codex R13
// P1-A sub-case 1: a real live process enumerated only via PGID membership
// cannot inherit a stale historical parent's identity when the watched parent's
// live lookup misses, while a real live PGID-only child of an actually live
// verified parent still passes bracketed verification and gets pinned.
func TestR13P1A_PGIDOnlyChildCannotInheritStaleParentIdentity(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 unavailable")
	}
	p := exec.Command(py, "-c", `
import os, signal
ch = os.fork()
if ch == 0:
    signal.alarm(8)
    os.setpgid(0, 0)
    print(os.getpid(), flush=True)
    os.read(0, 1)
    os._exit(0)
os.waitpid(ch, 0)
`)
	p.Env = []string{"PATH=/usr/bin:/bin"}
	in, err := p.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := p.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = in.Close()
		if waitErr := p.Wait(); waitErr != nil {
			t.Errorf("fixture wait failed: %v", waitErr)
		}
	}()

	var cid int
	if _, err := fmt.Fscanln(out, &cid); err != nil {
		t.Fatal(err)
	}
	pid := p.Process.Pid
	liveP, ok := inspectDarwinBasicProc(pid, false)
	if !ok {
		t.Fatal("missing live parent fixture")
	}
	liveC, ok := inspectDarwinBasicProc(cid, false)
	if !ok || liveC.PPID != pid || liveC.PGID != cid || liveP.PGID == cid {
		t.Fatalf("unexpected PGID fixture state: liveP=%+v liveC=%+v", liveP, liveC)
	}

	const (
		r = 952401
		d = 952402
	)
	root := lineageProcessInfo{PID: r, PPID: 1, PGID: r, Name: "root", StartToken: "1000000000.000001", EnvReadFailed: true}
	oldP := lineageProcessInfo{PID: pid, PPID: r, PGID: r, Name: "parent", StartToken: "1000000001.000001", EnvReadFailed: true}
	sibling := lineageProcessInfo{PID: d, PPID: r, PGID: cid, Name: "sibling", StartToken: "1000000002.000001", EnvReadFailed: true}
	if liveP.StartToken == oldP.StartToken {
		t.Fatal("fixture start tokens unexpectedly matched")
	}

	for _, miss := range []bool{false, true} {
		t.Run(fmt.Sprintf("P_lookup_miss=%v", miss), func(t *testing.T) {
			w := newDarwinKqueueWatcher()
			w.store = &lineageRegistryStore{
				dir:     t.TempDir(),
				entries: make(map[string]lineageRegistryEntry),
				probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
			}
			w.inspectBasicProcFn = func(id int, _ bool) (lineageProcessInfo, bool) {
				if id == pid && !miss {
					return liveP, true
				}
				if id == r {
					return root, true
				}
				return lineageProcessInfo{}, false
			}
			wl := &darwinWatchedLaunch{
				lease:       &ownership{},
				guard:       newLaunchGuardState(),
				rootPID:     r,
				rootToken:   root.StartToken,
				pgid:        r,
				watchedInfo: map[int]lineageProcessInfo{r: root, pid: oldP, d: sibling},
				entries:     make(map[int]*darwinWatchedPID),
				tags: LineageTags{
					OperationID:    "op-r13-p1a-pgid",
					LaunchID:       "launch-r13-p1a-pgid",
					DaemonPID:      os.Getpid(),
					DaemonInstance: CurrentDaemonInstanceID(),
				},
			}
			for id, a := range wl.watchedInfo {
				wl.entries[id] = &darwinWatchedPID{wl: wl, pid: id, token: a.StartToken}
				if id != r {
					wl.entries[id].parentPID = r
					wl.entries[id].parentToken = root.StartToken
				}
			}
			w.commitDiscovered(wl, []darwinCapturedChild{
				{info: sibling, parentPID: r, parentToken: root.StartToken, verifiedParentEdge: true},
			}, nil, 0)
			pinned := make(map[int]bool)
			for _, e := range w.store.snapshotEntries() {
				pinned[e.PID] = true
			}
			if !pinned[d] {
				t.Fatalf("positive control sibling D missing; pinned=%v", pinned)
			}
			if pinned[cid] {
				t.Fatalf("PGID-only child %d inherited stale parent %d identity; pinned=%v", cid, pid, pinned)
			}
		})
	}

	t.Run("positive_control_live_parent_pgid_only_child_pinned", func(t *testing.T) {
		w := newDarwinKqueueWatcher()
		w.store = &lineageRegistryStore{
			dir:     t.TempDir(),
			entries: make(map[string]lineageRegistryEntry),
			probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
		}
		// Use liveP as the genuine verified launch root and a synthetic sibling
		// sharing cid's PGID so cid is discovered strictly via pgidsToCheck and
		// must pass live bracketed verifyParentChildEdge(pid, liveP.StartToken, cid, liveC.StartToken).
		liveSib := lineageProcessInfo{PID: d, PPID: pid, PGID: cid, Name: "sibling", StartToken: "9999999999.000001", EnvReadFailed: true}
		wl := &darwinWatchedLaunch{
			lease:       &ownership{},
			guard:       newLaunchGuardState(),
			rootPID:     pid,
			rootToken:   liveP.StartToken,
			pgid:        liveP.PGID,
			watchedInfo: map[int]lineageProcessInfo{pid: liveP, d: liveSib},
			entries: map[int]*darwinWatchedPID{
				pid: {pid: pid, token: liveP.StartToken},
				d:   {pid: d, token: liveSib.StartToken, parentPID: pid, parentToken: liveP.StartToken},
			},
			tags: LineageTags{
				OperationID:    "op-r13-p1a-live-ctrl",
				LaunchID:       "launch-r13-p1a-live-ctrl",
				DaemonPID:      os.Getpid(),
				DaemonInstance: CurrentDaemonInstanceID(),
			},
		}
		w.commitDiscovered(wl, []darwinCapturedChild{
			{info: liveSib, parentPID: pid, parentToken: liveP.StartToken, verifiedParentEdge: true},
		}, nil, 0)
		pinned := make(map[int]bool)
		for _, e := range w.store.snapshotEntries() {
			pinned[e.PID] = true
		}
		if !pinned[cid] {
			t.Fatalf("genuine live PGID-only child %d of live verified root %d was not pinned; pinned=%v", cid, pid, pinned)
		}
	})
}

// TestR13P2B_GenuineRevocationCapRetainsStagedInvalidationAfterMetaRemoval
// verifies Codex R13 P2-B: when 512+ genuine per-parent revocations occur after
// secondary NOTE_EXIT removed exitWatchMeta for an invalidated parent whose
// primary entry still holds staged elapsed credit, advancing the conservative
// revocation watermark keeps that generation invalidated so commitStagedReconciles
// rejects the staged credit and records an observation gap.
func TestR13P2B_GenuineRevocationCapRetainsStagedInvalidationAfterMetaRemoval(t *testing.T) {
	w := newDarwinKqueueWatcher()
	guard := newLaunchGuardState()
	wl := &darwinWatchedLaunch{
		guard:   guard,
		entries: make(map[int]*darwinWatchedPID),
	}
	w.launches[&ownership{}] = wl
	e := &darwinWatchedPID{
		wl:                     wl,
		pid:                    500,
		startAbs:               500,
		exitWatchGen:           1,
		exitWatchActive:        true,
		stagedPending:          true,
		stagedElapsed:          100,
		unmeasuredWatchedExits: 1,
	}
	wl.entries[500] = e

	w.exitSamplesMu.Lock()
	w.exitAdmitGen = 513
	for i := 0; i < 513; i++ {
		pid := 500 + i
		gen := uint64(i + 1)
		if i == 0 || i == 511 {
			pid = 500 + 511 - i
			gen = uint64(512 - i)
		}
		k := darwinParentWatchKey{pid: pid, startAbs: uint64(pid), admitGen: gen}
		w.exitWatchMeta[pid] = &darwinExitWatchMeta{
			pid:                  pid,
			startAbs:             k.startAbs,
			admitGen:             k.admitGen,
			parentCreditDisabled: true,
		}
		w.revokeParentProofsForKeyLocked(k)
		// Secondary NOTE_EXIT drops metadata before the main loop consumes exit.
		delete(w.exitWatchMeta, pid)
	}
	watermark := w.exitRevokedAllUpToGen
	mapLen := len(w.revokedParentProofs)
	w.exitSamplesMu.Unlock()

	if watermark < 513 {
		t.Fatalf("expected revocation watermark >= 513 at cap overflow, got watermark=%d mapLen=%d", watermark, mapLen)
	}
	if !w.isParentProofInvalidated(500, 500, 1) {
		t.Fatalf("revoked generation 1 lost invalidation after cap overflow (watermark=%d mapLen=%d)", watermark, mapLen)
	}
	w.commitStagedReconciles()
	if !guard.hasObservationGap() || e.accountedChildElapsed != 0 {
		t.Fatalf("revoked staged credit was accepted: gap=%v elapsed=%d", guard.hasObservationGap(), e.accountedChildElapsed)
	}
}
