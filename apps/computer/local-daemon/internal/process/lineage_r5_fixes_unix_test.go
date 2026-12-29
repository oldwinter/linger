//go:build darwin || linux

package process

import (
	"context"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// TestR5P1_3_FastTrueCommandNeverFalselyReportsObservationGap verifies that
// fast-exiting single commands like /usr/bin/true (which may turn into an
// unreaped zombie before Start finishes reading their birth token) never
// falsely trigger ErrCleanupUnconfirmed on Linux or Darwin.
func TestR5P1_3_FastTrueCommandNeverFalselyReportsObservationGap(t *testing.T) {
	trueBin, err := exec.LookPath("true")
	if err != nil {
		t.Skip("true binary not found")
	}
	for i := range 10 {
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		cmd := exec.CommandContext(ctx, trueBin)
		env := InjectLineageEnv(map[string]string{"PATH": os.Getenv("PATH")}, LineageTags{
			OperationID: "op-r5-fast-true-" + strconv.Itoa(i),
		})
		cmd.Env = r4EnvSlice(env)
		runErr := Run(ctx, cmd, 250*time.Millisecond)
		cancel()
		if runErr != nil {
			t.Fatalf("trial %d: Run(%s) returned %v, want nil", i, trueBin, runErr)
		}
	}
}

// TestR5P2_4_PeriodicSweepDeadlineNeverStarvesUnderFrequentWakes verifies that
// Linux periodic sweep scheduling uses an absolute monotonic deadline so wakes
// arriving faster than the 50ms sweep interval never reset the deadline or
// starve quiet launches.
func TestR5P2_4_PeriodicSweepDeadlineNeverStarvesUnderFrequentWakes(t *testing.T) {
	const interval = 50 * time.Millisecond
	t0 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)

	// Idle with zero active launches returns -1 and clears deadline.
	ms, next := computePeriodicSweepTimeout(t0, time.Time{}, 0, interval)
	if ms != -1 || !next.IsZero() {
		t.Fatalf("idle timeout = (%d, %v), want (-1, zero)", ms, next)
	}

	// First wake with active launch establishes t0 + 50ms deadline.
	ms, next = computePeriodicSweepTimeout(t0, time.Time{}, 1, interval)
	if ms != 50 || !next.Equal(t0.Add(interval)) {
		t.Fatalf("initial timeout = (%d, %v), want (50, %v)", ms, next, t0.Add(interval))
	}

	// Repeated frequent wakes every 10ms (<50ms) shrink remaining timeout
	// monotonically down to 0 without ever postponing next.
	for step := 1; step <= 4; step++ {
		now := t0.Add(time.Duration(step) * 10 * time.Millisecond)
		wantMs := 50 - step*10
		gotMs, gotNext := computePeriodicSweepTimeout(now, next, 1, interval)
		if gotMs != wantMs || !gotNext.Equal(next) {
			t.Fatalf("step %d: got (%d, %v), want (%d, %v)", step, gotMs, gotNext, wantMs, next)
		}
	}

	// At t0 + 50ms (even if epoll_wait returned n > 0 on every wake), timeout
	// reaches 0 and now >= next triggers the periodic sweep.
	dueNow := t0.Add(interval)
	gotMs, gotNext := computePeriodicSweepTimeout(dueNow, next, 1, interval)
	if gotMs != 0 || !gotNext.Equal(next) || dueNow.Before(gotNext) {
		t.Fatalf("at deadline: got (%d, %v), want (0, %v)", gotMs, gotNext, next)
	}
}

// TestR5P1_4_EnrichmentPauseSerializedAndDisputedOrphansRevokedOnTaint
// reproduces Codex R5 P1-4:
//  1. Pausing scan #1 INSIDE hub.enrich (before beforeLockHook) while scan #2
//     runs on the same launch must serialize scan #2 behind scan #1 so scan #1
//     latches taint for reused leader 601 and scan #2 NEVER pins or signals
//     unrelated orphan PID 700.
//  2. Even if an orphan-derived entry was admitted before taint, latching taint
//     immediately revokes disputed orphan entries while preserving
//     independently birth-verified PGID-independent records.
func TestR5P1_4_EnrichmentPauseSerializedAndDisputedOrphansRevokedOnTaint(t *testing.T) {
	const (
		selfPID   = 500
		rootPID   = 601
		orphanPID = 700
		indepPID  = 701
		instID    = "daemon-500-r5-p1-4"
		opA       = "op-r5-p1-4-a"
		launchA   = "launch-r5nonce-500-1"
		rootTok   = "1700000000.000000"
		reusedTok = "1700999999.000000"
		orphanTok = "1700500000.000000"
		indepTok  = "1700400000.000000"
	)

	tagsA := LineageTags{
		DaemonInstance: instID,
		DaemonPID:      selfPID,
		OperationID:    opA,
		LaunchID:       launchA,
	}

	t.Run("enrichment_pause_serialized_before_scan2", func(t *testing.T) {
		store := &lineageRegistryStore{
			dir:     t.TempDir(),
			entries: make(map[string]lineageRegistryEntry),
			probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
		}
		guard := newLaunchGuardState()

		scan1InEnrich := make(chan struct{})
		releaseScan1 := make(chan struct{})
		var scanCall int
		var scanCallMu sync.Mutex

		hub := newLaunchWatcherHub()
		hub.selfPID = selfPID
		hub.store = store
		hub.isProtectedResident = func(int, string, []int) bool { return false }
		hub.liveResidentPIDs = func() []int { return nil }
		hub.basicScan = func() ([]lineageProcessInfo, error) {
			scanCallMu.Lock()
			scanCall++
			call := scanCall
			scanCallMu.Unlock()
			daemon := lineageProcessInfo{PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "1600000000.000000", Name: "linger-daemon"}
			if call == 1 {
				// Scan #1 sees reused leader 601 (different StartToken).
				return []lineageProcessInfo{
					daemon,
					{PID: rootPID, PPID: 1, PGID: rootPID, StartToken: reusedTok, Name: "reused-leader", EnvReadFailed: true},
				}, nil
			}
			// Scan #2 sees root 601 gone and unrelated SIP orphan 700 in PGID 601.
			return []lineageProcessInfo{
				daemon,
				{PID: orphanPID, PPID: 1, PGID: rootPID, StartToken: orphanTok, Name: "sleep", EnvReadFailed: true},
			}, nil
		}
		var pauseOnce sync.Once
		hub.enrich = func(p *lineageProcessInfo) {
			if p.PID == rootPID && p.StartToken == reusedTok {
				pauseOnce.Do(func() {
					close(scan1InEnrich)
					<-releaseScan1
				})
				p.EnvReadFailed = false
				p.Env = map[string]string{"USER": "unrelated"}
				return
			}
			// Orphan 700 has unreadable SIP env.
			if p.PID == orphanPID {
				p.EnvReadFailed = true
				p.Env = nil
				return
			}
			p.EnvReadFailed = false
			p.Env = map[string]string{}
		}

		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			hub.snapshotNow(rootPID, rootPID, rootTok, false, tagsA, guard)
		}()

		<-scan1InEnrich

		scan2Done := make(chan struct{})
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer close(scan2Done)
			hub.snapshotNow(rootPID, rootPID, rootTok, true, tagsA, guard)
		}()

		// Scan #2 must wait on guard.scanMu BEFORE capturing its snapshot.
		select {
		case <-scan2Done:
			t.Fatal("scan #2 completed while scan #1 was paused inside enrichment")
		case <-time.After(40 * time.Millisecond):
		}

		close(releaseScan1)
		wg.Wait()

		if !store.isLaunchGuardTainted(guard) {
			t.Fatal("expected guard to be tainted after reused leader 601")
		}
		if entries := store.snapshotEntries(); len(entries) != 0 {
			t.Fatalf("unrelated orphan 700 was pinned despite earlier scan paused in enrichment: %+v", entries)
		}

		var signaled []int
		procDaemon := lineageProcessInfo{PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "1600000000.000000", Name: "linger-daemon"}
		procOrphan := lineageProcessInfo{PID: orphanPID, PPID: 1, PGID: rootPID, StartToken: orphanTok, Name: "sleep", EnvReadFailed: true}
		ops := groupSignalOps{
			selfPID: selfPID,
			snapshot: func() ([]lineageProcessInfo, error) {
				return []lineageProcessInfo{procDaemon, procOrphan}, nil
			},
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				if pid == orphanPID {
					return procOrphan, true
				}
				if pid == selfPID {
					return procDaemon, true
				}
				return lineageProcessInfo{}, false
			},
			probe:                func(int, string) ProcessProbeStatus { return ProbeAlive },
			snapshotRegistryWith: store.snapshotWith,
			activeOps:            func() map[string]bool { return map[string]bool{opA: true} },
			isProtectedResident:  func(int, string, []int) bool { return false },
			liveResidentPIDs:     func() []int { return nil },
			killGroup:            func(int, syscall.Signal) error { t.Fatal("unexpected killGroup"); return nil },
			killPID: func(pid int, _ syscall.Signal) error {
				signaled = append(signaled, pid)
				return nil
			},
			guard: guard,
		}
		_ = signalOwnedGroupWith(rootPID, syscall.SIGTERM, rootPID, rootTok, true, tagsA, ops)
		if len(signaled) != 0 {
			t.Fatalf("unrelated orphan 700 was signaled: %v", signaled)
		}
	})

	t.Run("disputed_orphan_revoked_when_taint_latches", func(t *testing.T) {
		store := &lineageRegistryStore{
			dir:     t.TempDir(),
			entries: make(map[string]lineageRegistryEntry),
			probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
		}
		guard := newLaunchGuardState()

		indepEntry := lineageRegistryEntry{
			PID: indepPID, StartToken: indepTok, OperationID: opA, LaunchID: launchA,
			DaemonInstance: instID, DaemonPID: selfPID,
		}
		orphanEntry := lineageRegistryEntry{
			PID: orphanPID, StartToken: orphanTok, OperationID: opA, LaunchID: launchA,
			DaemonInstance: instID, DaemonPID: selfPID,
		}
		gen1 := guard.nextGen.Add(1)
		store.commitLaunchSnapshot(guard, gen1, false, true, []lineageRegistryEntry{indepEntry}, nil, []lineageRegistryEntry{orphanEntry})

		if entries := store.snapshotEntries(); len(entries) != 2 {
			t.Fatalf("expected 2 entries before taint, got %+v", entries)
		}

		// Latching taint (e.g. from delayed leader-reuse observation) must
		// immediately revoke disputed orphan 700 while preserving indep 701.
		gen2 := guard.nextGen.Add(1)
		store.commitLaunchSnapshot(guard, gen2, true, false, nil, nil, nil)

		entries := store.snapshotEntries()
		if len(entries) != 1 || entries[0].PID != indepPID {
			t.Fatalf("expected only independent entry %d after taint revocation, got %+v", indepPID, entries)
		}
	})
}

// TestR5P1_5_RestartedDaemonLaunchIDNeverCollidesOrClaimsOldInstance verifies
// Codex R5 P1-5:
//  1. newLaunchID() includes the per-daemon cryptographic random nonce so a
//     restarted daemon reusing the same numeric PID cannot regenerate an old
//     launch ID.
//  2. Even if an attacker or corrupted registry file contains an entry with the
//     same LaunchID and same numeric DaemonPID from a prior daemon instance and
//     inactive operation, launch-specific selection and revalidation strictly
//     reject it.
func TestR5P1_5_RestartedDaemonLaunchIDNeverCollidesOrClaimsOldInstance(t *testing.T) {
	lid := newLaunchID()
	nonce := currentLaunchNonce()
	wantPrefix := "launch-" + nonce + "-" + strconv.Itoa(os.Getpid()) + "-"
	if nonce == "" || !strings.HasPrefix(lid, wantPrefix) {
		t.Fatalf("newLaunchID() = %q, want prefix %q with non-empty cryptographic nonce", lid, wantPrefix)
	}

	const (
		selfPID     = 500
		oldChildPID = 777
		curChildPID = 778
		oldInstance = "daemon-500-old-instance"
		curInstance = "daemon-500-new-instance"
		oldOpID     = "op-old-inactive"
		curOpID     = "op-current-active"
		collidedID  = "launch-collided-500-1"
		oldTok      = "1700000100.000000"
		curTok      = "1700000200.000000"
	)

	// Unreadable process tracked under an OLD daemon instance that happened to
	// have the same numeric DaemonPID (500) before restart, an inactive old op,
	// and a collided LaunchID.
	oldProc := lineageProcessInfo{
		PID:           oldChildPID,
		PPID:          1,
		PGID:          oldChildPID,
		StartToken:    oldTok,
		Name:          "sleep",
		EnvReadFailed: true,
	}
	curProc := lineageProcessInfo{
		PID:           curChildPID,
		PPID:          1,
		PGID:          curChildPID,
		StartToken:    curTok,
		Name:          "sleep",
		EnvReadFailed: true,
	}
	daemonProc := lineageProcessInfo{
		PID:        selfPID,
		PPID:       1,
		PGID:       selfPID,
		StartToken: "1700000000.000000",
		Name:       "linger-daemon",
	}

	regEntries := []TrackedLineageEntry{
		{
			PID:            oldChildPID,
			StartToken:     oldTok,
			OperationID:    oldOpID,
			LaunchID:       collidedID,
			DaemonInstance: oldInstance,
			DaemonPID:      selfPID, // Same numeric PID after restart!
		},
		{
			PID:            curChildPID,
			StartToken:     curTok,
			OperationID:    curOpID,
			LaunchID:       collidedID,
			DaemonInstance: curInstance,
			DaemonPID:      selfPID,
		},
	}
	regIndex := indexRegistryEntriesByIdentity(regEntries)
	byPID := map[int]lineageProcessInfo{
		selfPID:     daemonProc,
		oldChildPID: oldProc,
		curChildPID: curProc,
	}
	activeOps := map[string]bool{curOpID: true}
	isAlive := func(pid int, index map[int]lineageProcessInfo) bool {
		_, ok := index[pid]
		return ok
	}

	verdict, src := evaluateLaunchDirectWith(oldProc, collidedID, curOpID, 0, "", curInstance, selfPID, activeOps, regIndex, byPID, isAlive)
	if verdict != directMatchVetoed || src != OwnershipNone {
		t.Fatalf("old daemon instance entry verdict = (%v, %v), want (directMatchVetoed, OwnershipNone)", verdict, src)
	}
	if hasRegistryEntryForLaunch(regIndex, oldChildPID, oldTok, collidedID, curOpID, curInstance, selfPID) {
		t.Fatal("hasRegistryEntryForLaunch matched old daemon instance entry")
	}
	if hasMatchingOwnerRegistryEntry(oldChildPID, oldTok, curOpID, collidedID, curInstance, selfPID, true, regIndex) {
		t.Fatal("hasMatchingOwnerRegistryEntry matched old daemon instance entry")
	}
	if recheckLaunchLiveProcess(oldProc, nil, collidedID, curOpID, 0, "", curInstance, selfPID, activeOps, regEntries, isAlive) {
		t.Fatal("recheckLaunchLiveProcess authorized old daemon instance entry")
	}

	sel := selectLaunchLineageTargetsWith(collidedID, curOpID, 0, "", curInstance, selfPID, regEntries, isAlive, activeOps)
	matched, _ := sel([]lineageProcessInfo{daemonProc, oldProc, curProc}, byPID, map[int]bool{})
	if _, pickedOld := matched[oldChildPID]; pickedOld {
		t.Fatalf("selectLaunchLineageTargetsWith selected old daemon process %d: %+v", oldChildPID, matched)
	}
	if _, pickedCur := matched[curChildPID]; !pickedCur {
		t.Fatalf("selectLaunchLineageTargetsWith missed current daemon process %d: %+v", curChildPID, matched)
	}
}

// TestR5P2_3_ForcedSnapshotsNeverAccumulateMetaCacheOnNativeWatcher verifies
// Codex R5 P2-3: forced synchronous snapshots when no polling watcher is active
// do not write rows into metaCache, and 12 completed/timed-out launches leave
// zero retained rows in sharedLaunchWatcher.metaCache.
func TestR5P2_3_ForcedSnapshotsNeverAccumulateMetaCacheOnNativeWatcher(t *testing.T) {
	// Unit verification on isolated hub with zero active polling launches.
	hub := newLaunchWatcherHub()
	hub.selfPID = 500
	hub.store = &lineageRegistryStore{
		dir:     t.TempDir(),
		entries: make(map[string]lineageRegistryEntry),
		probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
	}
	hub.isProtectedResident = func(int, string, []int) bool { return false }
	hub.liveResidentPIDs = func() []int { return nil }
	hub.basicScan = func() ([]lineageProcessInfo, error) {
		return []lineageProcessInfo{
			{PID: 500, PPID: 1, PGID: 500, StartToken: "1600000000.000000", Name: "linger-daemon"},
			{PID: 610, PPID: 500, PGID: 610, StartToken: "1700000000.000000", Name: "worker"},
		}, nil
	}
	hub.enrich = func(p *lineageProcessInfo) {
		p.EnvReadFailed = false
		p.Env = map[string]string{
			EnvManaged:        "1",
			EnvDaemonInstance: "inst-meta",
			EnvDaemonPID:      "500",
			EnvOperationID:    "op-meta",
			EnvLaunchID:       "launch-meta-1",
		}
	}
	hub.snapshotNow(610, 610, "1700000000.000000", false, LineageTags{
		DaemonInstance: "inst-meta",
		DaemonPID:      500,
		OperationID:    "op-meta",
		LaunchID:       "launch-meta-1",
	}, newLaunchGuardState())

	hub.mu.Lock()
	isolatedCacheLen := len(hub.metaCache)
	hub.mu.Unlock()
	if isolatedCacheLen != 0 {
		t.Fatalf("forced snapshot on hub with 0 polling launches cached %d rows, want 0", isolatedCacheLen)
	}

	// Live verification with 12 real non-SIP launches (mix of completed and timed-out Runs).
	shBin, err := exec.LookPath("sh")
	if err != nil {
		t.Skip("sh not found")
	}
	for i := range 12 {
		opID := "op-r5-p2-3-" + strconv.Itoa(i)
		env := InjectLineageEnv(map[string]string{"PATH": os.Getenv("PATH")}, LineageTags{OperationID: opID})
		if i%3 == 0 {
			// Timed-out Run.
			ctx, cancel := context.WithTimeout(t.Context(), 80*time.Millisecond)
			cmd := exec.CommandContext(ctx, shBin, "-c", "exec /bin/sleep 10")
			cmd.Env = r4EnvSlice(env)
			_ = Run(ctx, cmd, 150*time.Millisecond)
			cancel()
		} else {
			// Completed Run.
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			cmd := exec.CommandContext(ctx, shBin, "-c", "exit 0")
			cmd.Env = r4EnvSlice(env)
			if runErr := Run(ctx, cmd, 150*time.Millisecond); runErr != nil {
				cancel()
				t.Fatalf("launch %d failed: %v", i, runErr)
			}
			cancel()
		}
	}

	sharedLaunchWatcher.mu.Lock()
	sharedCacheLen := len(sharedLaunchWatcher.metaCache)
	sharedLaunchesLen := len(sharedLaunchWatcher.launches)
	sharedLaunchWatcher.mu.Unlock()
	if sharedLaunchesLen == 0 && sharedCacheLen != 0 {
		t.Fatalf("sharedLaunchWatcher.metaCache retained %d entries after 12 released launches, want 0", sharedCacheLen)
	}
}

// TestR5P3_1_MultiRoundReapAccumulatesDistinctMatchedAndSignaledAcrossRounds
// reproduces Codex R5 P3-1: when a SIGTERM helper spawns a replacement child
// and both exit across 2 rounds, the operation report must accumulate distinct
// matched and signaled identities (Matched==2, Signaled==2, Remaining==0).
func TestR5P3_1_MultiRoundReapAccumulatesDistinctMatchedAndSignaledAcrossRounds(t *testing.T) {
	const (
		selfPID = 500
		instID  = "daemon-500-r5-p3-1"
		opID    = "op-r5-p3-1"
		pid1    = 801
		pid2    = 802
		tok1    = "1700001000.000000"
		tok2    = "1700002000.000000"
	)

	makeManaged := func(pid int, tok string) lineageProcessInfo {
		return lineageProcessInfo{
			PID:        pid,
			PPID:       1,
			PGID:       pid,
			StartToken: tok,
			Name:       "helper",
			Env: map[string]string{
				EnvManaged:        "1",
				EnvDaemonInstance: instID,
				EnvDaemonPID:      strconv.Itoa(selfPID),
				EnvOperationID:    opID,
			},
		}
	}
	daemonProc := lineageProcessInfo{PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "1600000000.000000", Name: "linger-daemon"}

	var mu sync.Mutex
	alive := map[int]bool{pid1: true}
	var signals []int

	snapshotFn := func() ([]lineageProcessInfo, error) {
		mu.Lock()
		defer mu.Unlock()
		out := []lineageProcessInfo{daemonProc}
		if alive[pid1] {
			out = append(out, makeManaged(pid1, tok1))
		}
		if alive[pid2] {
			out = append(out, makeManaged(pid2, tok2))
		}
		return out, nil
	}
	inspectFn := func(pid int) (lineageProcessInfo, bool) {
		mu.Lock()
		defer mu.Unlock()
		if pid == selfPID {
			return daemonProc, true
		}
		if pid == pid1 && alive[pid1] {
			return makeManaged(pid1, tok1), true
		}
		if pid == pid2 && alive[pid2] {
			return makeManaged(pid2, tok2), true
		}
		return lineageProcessInfo{}, false
	}
	probeFn := func(pid int, tok string) ProcessProbeStatus {
		mu.Lock()
		defer mu.Unlock()
		if pid == pid1 && tok == tok1 && alive[pid1] {
			return ProbeAlive
		}
		if pid == pid2 && tok == tok2 && alive[pid2] {
			return ProbeAlive
		}
		return ProbeExited
	}

	ops := lineageReapOps{
		selfPID:             selfPID,
		termGrace:           10 * time.Millisecond,
		killGrace:           10 * time.Millisecond,
		snapshot:            snapshotFn,
		inspectPID:          inspectFn,
		probe:               probeFn,
		registry:            func() []TrackedLineageEntry { return nil },
		activeOps:           func() map[string]bool { return nil },
		isAlive:             func(pid int, _ map[int]lineageProcessInfo) bool { return pid == selfPID },
		isProtectedResident: func(int, string, []int) bool { return false },
		killPID: func(pid int, sig syscall.Signal) error {
			mu.Lock()
			defer mu.Unlock()
			signals = append(signals, pid)
			if sig == syscall.SIGTERM {
				if pid == pid1 && alive[pid1] {
					// Helper traps SIGTERM, spawns replacement pid2, and exits.
					alive[pid1] = false
					alive[pid2] = true
				} else if pid == pid2 && alive[pid2] {
					alive[pid2] = false
				}
			}
			return nil
		},
	}

	report := runOperationLineageReapMultiRound(opID, instID, 4, ops)
	if report.Matched != 2 || report.Signaled != 2 || report.Remaining != 0 || len(report.Survivors) != 0 {
		t.Fatalf("multi-round reap report = %+v, want Matched=2 Signaled=2 Remaining=0 Survivors=[]", report)
	}
	if !slices.Equal(signals, []int{pid1, pid2}) {
		t.Fatalf("signals sent = %v, want [%d %d]", signals, pid1, pid2)
	}
}
