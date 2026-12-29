//go:build darwin || linux

package process

import (
	"slices"
	"strconv"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func TestLaunchDescendantSnapshotPinsSIPTreeAndOrphanSafely(t *testing.T) {
	const (
		selfPID  = 500
		rootPID  = 601
		childPID = 602
		grandPID = 603
		instID   = "daemon-500-launch-sip"
		opA      = "plugin-stdio-a"
		opB      = "op-B-active"
		rootTok  = "1700400001.100000"
		childTok = "1700400001.200000"
		grandTok = "1700400001.300000"
	)
	procDaemon := lineageProcessInfo{
		PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "1700400000.000000",
		Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon",
	}
	procRoot := lineageProcessInfo{
		PID: rootPID, PPID: selfPID, PGID: rootPID, StartToken: rootTok, Name: "sh",
		EnvReadFailed: true,
	}
	procChild := lineageProcessInfo{
		PID: childPID, PPID: rootPID, PGID: rootPID, StartToken: childTok, Name: "sh",
		EnvReadFailed: true,
	}
	procGrand := lineageProcessInfo{
		PID: grandPID, PPID: childPID, PGID: rootPID, StartToken: grandTok, Name: "sleep",
		EnvReadFailed: true,
	}
	tagsA := LineageTags{DaemonInstance: instID, DaemonPID: selfPID, OperationID: opA}

	t.Run("live_verified_root_pins_SIP_tree_and_signals_leaves_first", func(t *testing.T) {
		store := &lineageRegistryStore{
			dir:     t.TempDir(),
			entries: make(map[string]lineageRegistryEntry),
			probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
		}
		snapshot := []lineageProcessInfo{procDaemon, procRoot, procChild, procGrand}
		snapshotLaunchDescendantsFromSnapshot(
			rootPID, rootPID, rootTok, false, tagsA, selfPID, snapshot, store,
			func(int, string, []int) bool { return false },
		)

		entries := store.snapshotEntries()
		gotPIDs := make([]int, 0, len(entries))
		for _, e := range entries {
			if e.OperationID == opA {
				gotPIDs = append(gotPIDs, e.PID)
			}
		}
		slices.Sort(gotPIDs)
		if !slices.Equal(gotPIDs, []int{rootPID, childPID, grandPID}) {
			t.Fatalf("pinned SIP tree PIDs = %v, want [%d %d %d]", gotPIDs, rootPID, childPID, grandPID)
		}

		// Verify signalOwnedGroupWith signals leaves-first (grand -> child -> root).
		byPID := map[int]lineageProcessInfo{
			selfPID:  procDaemon,
			rootPID:  procRoot,
			childPID: procChild,
			grandPID: procGrand,
		}
		var order []int
		ops := groupSignalOps{
			selfPID: selfPID,
			snapshotStatus: func() (lineageSnapshotResult, error) {
				return lineageSnapshotResult{processes: snapshot}, nil
			},
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				p, ok := byPID[pid]
				return p, ok
			},
			probe:                func(int, string) ProcessProbeStatus { return ProbeAlive },
			snapshotRegistryWith: store.snapshotWith,
			activeOps:            func() map[string]bool { return nil },
			isProtectedResident:  func(int, string, []int) bool { return false },
			liveResidentPIDs:     func() []int { return nil },
			killGroup:            func(int, syscall.Signal) error { t.Fatal("unexpected killGroup on unreadable env"); return nil },
			killPID: func(pid int, _ syscall.Signal) error {
				order = append(order, pid)
				return nil
			},
		}
		if err := signalOwnedGroupWith(rootPID, syscall.SIGKILL, rootPID, rootTok, true, tagsA, ops); err != nil {
			t.Fatalf("signalOwnedGroupWith: %v", err)
		}
		if !slices.Equal(order, []int{grandPID, childPID, rootPID}) {
			t.Fatalf("per-PID signal order = %v, want leaves-first [%d %d %d]", order, grandPID, childPID, rootPID)
		}
	})

	t.Run("fast_exiting_root_pins_exclusive_pgid_SIP_orphan_born_after_root", func(t *testing.T) {
		store := &lineageRegistryStore{
			dir:     t.TempDir(),
			entries: make(map[string]lineageRegistryEntry),
			probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
		}
		orphan := lineageProcessInfo{
			PID: grandPID, PPID: 1, PGID: rootPID, StartToken: grandTok, Name: "sleep",
			EnvReadFailed: true,
		}
		olderUnrelated := lineageProcessInfo{
			PID: 604, PPID: 1, PGID: rootPID, StartToken: "1700400001.000001", Name: "sleep",
			EnvReadFailed: true,
		}
		snapshot := []lineageProcessInfo{procDaemon, orphan, olderUnrelated}
		snapshotLaunchDescendantsFromSnapshot(
			rootPID, rootPID, rootTok, true, tagsA, selfPID, snapshot, store,
			func(int, string, []int) bool { return false },
		)

		entries := store.snapshotEntries()
		if len(entries) != 1 || entries[0].PID != grandPID || entries[0].StartToken != grandTok {
			t.Fatalf("expected only post-root orphan %d pinned, got %+v", grandPID, entries)
		}

		byPID := map[int]lineageProcessInfo{selfPID: procDaemon, grandPID: orphan}
		var killed []int
		ops := groupSignalOps{
			selfPID: selfPID,
			snapshotStatus: func() (lineageSnapshotResult, error) {
				return lineageSnapshotResult{processes: []lineageProcessInfo{procDaemon, orphan}}, nil
			},
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				p, ok := byPID[pid]
				return p, ok
			},
			probe:                func(int, string) ProcessProbeStatus { return ProbeAlive },
			snapshotRegistryWith: store.snapshotWith,
			activeOps:            func() map[string]bool { return nil },
			isProtectedResident:  func(int, string, []int) bool { return false },
			liveResidentPIDs:     func() []int { return nil },
			killGroup:            func(int, syscall.Signal) error { t.Fatal("unexpected killGroup after root exited"); return nil },
			killPID: func(pid int, _ syscall.Signal) error {
				killed = append(killed, pid)
				return nil
			},
		}
		if err := signalOwnedGroupWith(rootPID, syscall.SIGKILL, rootPID, "", true, tagsA, ops); err != nil {
			t.Fatalf("signalOwnedGroupWith: %v", err)
		}
		if !slices.Equal(killed, []int{grandPID}) {
			t.Fatalf("killed = %v, want [%d]", killed, grandPID)
		}
	})

	t.Run("negative_security_vetoes_refuse_SIP_pinning", func(t *testing.T) {
		for _, tc := range []struct {
			name        string
			rootExited  bool
			snapshot    []lineageProcessInfo
			seedEntries []lineageRegistryEntry
			activeOps   map[string]bool
			residentPID int
		}{
			{
				name: "corrupted_env_preserving_opB",
				snapshot: []lineageProcessInfo{
					procDaemon, procRoot,
					{
						PID: childPID, PPID: rootPID, PGID: rootPID, StartToken: childTok, Name: "worker",
						Env: map[string]string{EnvOperationID: opB}, EnvReadFailed: true,
					},
				},
			},
			{
				name: "env_tag_conflict",
				snapshot: []lineageProcessInfo{
					procDaemon, procRoot,
					{
						PID: childPID, PPID: rootPID, PGID: rootPID, StartToken: childTok, Name: "worker",
						EnvReadFailed: true, EnvTagConflict: true,
					},
				},
			},
			{
				name:       "reused_root_pid",
				rootExited: true,
				snapshot: []lineageProcessInfo{
					procDaemon,
					{PID: rootPID, PPID: 1, PGID: rootPID, StartToken: "1700499999.000000", Name: "unrelated"},
					{PID: childPID, PPID: 1, PGID: rootPID, StartToken: "1700500000.000000", Name: "sleep", EnvReadFailed: true},
				},
			},
			{
				name: "shared_pgid_with_active_sibling_opB",
				snapshot: []lineageProcessInfo{
					procDaemon, procRoot, procChild,
					{
						PID: 610, PPID: rootPID, PGID: rootPID, StartToken: "1700400001.500000", Name: "sleep",
						Env: map[string]string{
							EnvManaged:        "1",
							EnvDaemonInstance: instID,
							EnvDaemonPID:      strconv.Itoa(selfPID),
							EnvOperationID:    opB,
						},
					},
				},
				activeOps: map[string]bool{opB: true},
			},
			{
				name:        "protected_resident_in_pgid",
				snapshot:    []lineageProcessInfo{procDaemon, procRoot, procChild},
				residentPID: childPID,
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				store := &lineageRegistryStore{
					dir:         t.TempDir(),
					entries:     make(map[string]lineageRegistryEntry),
					probeFn:     func(int, string) ProcessProbeStatus { return ProbeAlive },
					activeOpsFn: func() map[string]bool { return tc.activeOps },
				}
				store.recordBatch(tc.seedEntries)
				snapshotLaunchDescendantsFromSnapshot(
					rootPID, rootPID, rootTok, tc.rootExited, tagsA, selfPID, tc.snapshot, store,
					func(pid int, _ string, _ []int) bool { return tc.residentPID > 0 && pid == tc.residentPID },
				)
				for _, entry := range store.snapshotEntries() {
					if entry.PID == childPID && entry.OperationID == opA {
						t.Fatalf("case %s unexpectedly pinned child %d under %s: %+v", tc.name, childPID, opA, entry)
					}
				}
			})
		}
	})
}

func TestLaunchDescendantSnapshotPinsCrossPGIDParentChain(t *testing.T) {
	const (
		selfPID      = 500
		rootPID      = 601
		setsidChild  = 710
		setsidGrand  = 711
		unrelatedPID = 720
		instID       = "daemon-500-cross-pgid"
		opA          = "plugin-stdio-cross"
		opB          = "op-B-active"
		rootTok      = "1700400001.100000"
		childTok     = "1700400001.200000"
		grandTok     = "1700400001.300000"
		unrelatedTok = "1700400001.400000"
	)
	procDaemon := lineageProcessInfo{
		PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "1700400000.000000",
		Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon",
	}
	procRoot := lineageProcessInfo{
		PID: rootPID, PPID: selfPID, PGID: rootPID, StartToken: rootTok, Name: "sh",
		EnvReadFailed: true,
	}
	// Separate-session child (PGID == setsidChild != rootPID) with SIP EnvReadFailed=true.
	procChild := lineageProcessInfo{
		PID: setsidChild, PPID: rootPID, PGID: setsidChild, StartToken: childTok, Name: "sh",
		EnvReadFailed: true,
	}
	procGrand := lineageProcessInfo{
		PID: setsidGrand, PPID: setsidChild, PGID: setsidChild, StartToken: grandTok, Name: "sleep",
		EnvReadFailed: true,
	}
	procUnrelated := lineageProcessInfo{
		PID: unrelatedPID, PPID: 1, PGID: unrelatedPID, StartToken: unrelatedTok, Name: "sleep",
		EnvReadFailed: true,
	}
	procOtherOp := lineageProcessInfo{
		PID: 730, PPID: rootPID, PGID: 730, StartToken: "1700400001.350000", Name: "worker",
		Env: map[string]string{
			EnvManaged:        "1",
			EnvDaemonInstance: instID,
			EnvDaemonPID:      strconv.Itoa(selfPID),
			EnvOperationID:    opB,
		},
	}
	tagsA := LineageTags{DaemonInstance: instID, DaemonPID: selfPID, OperationID: opA}

	store := &lineageRegistryStore{
		dir:         t.TempDir(),
		entries:     make(map[string]lineageRegistryEntry),
		probeFn:     func(int, string) ProcessProbeStatus { return ProbeAlive },
		activeOpsFn: func() map[string]bool { return map[string]bool{opB: true} },
	}
	snapshot := []lineageProcessInfo{procDaemon, procRoot, procChild, procGrand, procUnrelated, procOtherOp}
	snapshotLaunchDescendantsFromSnapshot(
		rootPID, rootPID, rootTok, false, tagsA, selfPID, snapshot, store,
		func(int, string, []int) bool { return false },
	)

	entries := store.snapshotEntries()
	gotPIDs := make([]int, 0, len(entries))
	for _, e := range entries {
		if e.OperationID == opA {
			gotPIDs = append(gotPIDs, e.PID)
		}
	}
	slices.Sort(gotPIDs)
	if !slices.Equal(gotPIDs, []int{rootPID, setsidChild, setsidGrand}) {
		t.Fatalf("cross-PGID pinned PIDs = %v, want [%d %d %d]", gotPIDs, rootPID, setsidChild, setsidGrand)
	}
}

func TestLaunchPGIDInvalidationPreventsReusedLeaderAndDrainedOrphanMisattribution(t *testing.T) {
	const (
		selfPID   = 500
		rootPID   = 601
		orphanPID = 700
		instID    = "daemon-500-pgid-invalidation"
		opA       = "plugin-stdio-old"
		rootTok   = "1700400001.100000"
		reusedTok = "1700499999.000000"
		orphanTok = "1700500000.000000"
	)
	procDaemon := lineageProcessInfo{
		PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "1700400000.000000",
		Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon",
	}
	procReusedLeader := lineageProcessInfo{
		PID: rootPID, PPID: 1, PGID: rootPID, StartToken: reusedTok, Name: "unrelated",
		EnvReadFailed: true,
	}
	procUnrelatedOrphan := lineageProcessInfo{
		PID: orphanPID, PPID: 1, PGID: rootPID, StartToken: orphanTok, Name: "sleep",
		EnvReadFailed: true,
	}
	tagsA := LineageTags{DaemonInstance: instID, DaemonPID: selfPID, OperationID: opA}

	t.Run("reused_leader_601_vanishes_then_orphan_700_is_never_adopted_or_signaled", func(t *testing.T) {
		store := &lineageRegistryStore{
			dir:     t.TempDir(),
			entries: make(map[string]lineageRegistryEntry),
			probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
		}
		// Snapshot 1: leader 601 was reused by an unrelated process -> rejected & PGID permanently tainted.
		snapshotLaunchDescendantsFromSnapshot(
			rootPID, rootPID, rootTok, true, tagsA, selfPID,
			[]lineageProcessInfo{procDaemon, procReusedLeader, procUnrelatedOrphan},
			store, func(int, string, []int) bool { return false },
		)
		if got := store.snapshotEntries(); len(got) != 0 {
			t.Fatalf("snapshot 1 pinned entries despite reused leader 601: %+v", got)
		}

		// Snapshot 2: reused leader 601 vanishes, leaving unrelated orphan 700 in PGID 601.
		snap2 := []lineageProcessInfo{procDaemon, procUnrelatedOrphan}
		snapshotLaunchDescendantsFromSnapshot(
			rootPID, rootPID, rootTok, true, tagsA, selfPID,
			snap2, store, func(int, string, []int) bool { return false },
		)
		if got := store.snapshotEntries(); len(got) != 0 {
			t.Fatalf("snapshot 2 erroneously adopted unrelated orphan 700 after leader 601 vanished: %+v", got)
		}

		// Confirm signalOwnedGroupWith also refuses to signal 700.
		byPID := map[int]lineageProcessInfo{selfPID: procDaemon, orphanPID: procUnrelatedOrphan}
		var killed []int
		ops := groupSignalOps{
			selfPID: selfPID,
			snapshotStatus: func() (lineageSnapshotResult, error) {
				return lineageSnapshotResult{processes: snap2}, nil
			},
			inspectPID:           func(pid int) (lineageProcessInfo, bool) { p, ok := byPID[pid]; return p, ok },
			probe:                func(int, string) ProcessProbeStatus { return ProbeAlive },
			snapshotRegistryWith: store.snapshotWith,
			activeOps:            func() map[string]bool { return nil },
			isProtectedResident:  func(int, string, []int) bool { return false },
			liveResidentPIDs:     func() []int { return nil },
			killGroup:            func(int, syscall.Signal) error { t.Fatal("unexpected killGroup after root exited"); return nil },
			killPID:              func(pid int, _ syscall.Signal) error { killed = append(killed, pid); return nil },
		}
		if err := signalOwnedGroupWith(rootPID, syscall.SIGKILL, rootPID, "", true, tagsA, ops); err != nil {
			t.Fatalf("signalOwnedGroupWith: %v", err)
		}
		if len(killed) != 0 {
			t.Fatalf("unrelated orphan 700 was unexpectedly signaled: %v", killed)
		}
	})

	t.Run("drained_pgid_permanently_forbids_later_orphan_adoption", func(t *testing.T) {
		store := &lineageRegistryStore{
			dir:     t.TempDir(),
			entries: make(map[string]lineageRegistryEntry),
			probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
		}
		// Snapshot 1: zero processes in PGID 601 (group drained).
		snapshotLaunchDescendantsFromSnapshot(
			rootPID, rootPID, rootTok, true, tagsA, selfPID,
			[]lineageProcessInfo{procDaemon},
			store, func(int, string, []int) bool { return false },
		)
		// Snapshot 2: unrelated orphan 700 appears later in PGID 601.
		snapshotLaunchDescendantsFromSnapshot(
			rootPID, rootPID, rootTok, true, tagsA, selfPID,
			[]lineageProcessInfo{procDaemon, procUnrelatedOrphan},
			store, func(int, string, []int) bool { return false },
		)
		if got := store.snapshotEntries(); len(got) != 0 {
			t.Fatalf("drained PGID erroneously adopted later orphan 700: %+v", got)
		}
	})

	t.Run("orphan_sweep_closes_after_first_root_exit_transition", func(t *testing.T) {
		store := &lineageRegistryStore{
			dir:     t.TempDir(),
			entries: make(map[string]lineageRegistryEntry),
			probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
		}
		realOrphan := lineageProcessInfo{
			PID: 603, PPID: 1, PGID: rootPID, StartToken: "1700400001.200000", Name: "sleep",
			EnvReadFailed: true,
		}
		snapshotLaunchDescendantsFromSnapshot(
			rootPID, rootPID, rootTok, true, tagsA, selfPID,
			[]lineageProcessInfo{procDaemon, realOrphan},
			store, func(int, string, []int) bool { return false },
		)
		snapshotLaunchDescendantsFromSnapshot(
			rootPID, rootPID, rootTok, true, tagsA, selfPID,
			[]lineageProcessInfo{procDaemon, realOrphan, procUnrelatedOrphan},
			store, func(int, string, []int) bool { return false },
		)
		for _, entry := range store.snapshotEntries() {
			if entry.PID == orphanPID {
				t.Fatalf("later PPID=1 orphan 700 was unexpectedly adopted after sweep closed: %+v", entry)
			}
		}
	})
}

func TestLaunchWatcherCoalescingCandidateFilteringAndBackoff(t *testing.T) {
	const selfPID = 500
	store := &lineageRegistryStore{
		dir:     t.TempDir(),
		entries: make(map[string]lineageRegistryEntry),
		probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
	}
	baseNow := time.Unix(1700500000, 0)
	now := baseNow

	// Build a 500-process table: daemon + 3 tracked roots + 496 unrelated processes.
	table := make([]lineageProcessInfo, 0, 500)
	table = append(table, lineageProcessInfo{
		PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "1700400000.000000",
		Name: "linger-computer-daemon", EnvReadFailed: true,
	})
	roots := []int{601, 602, 603}
	for _, r := range roots {
		table = append(table, lineageProcessInfo{
			PID: r, PPID: selfPID, PGID: r, StartToken: "1700400001.100000",
			Name: "sh", EnvReadFailed: true,
		})
	}
	for pid := 1000; pid < 1496; pid++ {
		table = append(table, lineageProcessInfo{
			PID: pid, PPID: 1, PGID: pid, StartToken: "1700400000.500000",
			Name: "unrelated", EnvReadFailed: true,
		})
	}

	var basicScans atomic.Int64
	var enrichCalls atomic.Int64
	enrichedPIDs := make(map[int]int)

	hub := newLaunchWatcherHub()
	hub.selfPID = selfPID
	hub.store = store
	hub.now = func() time.Time { return now }
	hub.isProtectedResident = func(int, string, []int) bool { return false }
	hub.liveResidentPIDs = func() []int { return nil }
	hub.basicScan = func() ([]lineageProcessInfo, error) {
		basicScans.Add(1)
		return slices.Clone(table), nil
	}
	hub.enrich = func(p *lineageProcessInfo) {
		enrichCalls.Add(1)
		enrichedPIDs[p.PID]++
		if p.PID == selfPID {
			p.ExecPath = "/bin/linger-computer-daemon"
			p.EnvReadFailed = false
		}
	}

	// Register 3 concurrent idle launches at staggered 2ms intervals (within the 10ms coalesce window).
	leases := make([]*ownership, len(roots))
	for i, r := range roots {
		lease := &ownership{started: true, lineageTracked: true, lineageRootPID: r, lineageRootToken: "1700400001.100000"}
		leases[i] = lease
		hub.mu.Lock()
		hub.launches[lease] = &watchedLaunch{
			lease:     lease,
			pgid:      r,
			rootPID:   r,
			rootToken: "1700400001.100000",
			tags:      LineageTags{DaemonInstance: "inst-1", DaemonPID: selfPID, OperationID: "op-" + strconv.Itoa(i)},
			step:      0,
			nextDue:   baseNow.Add(20*time.Millisecond + time.Duration(i*2)*time.Millisecond),
		}
		hub.mu.Unlock()
	}

	// Tick 1 at t=20ms: all 3 launches coalesce into ONE basic scan, and ONLY
	// the 4 candidate PIDs (selfPID + 3 roots) are enriched — zero of the 496 unrelated PIDs.
	now = baseNow.Add(20 * time.Millisecond)
	hub.scanDueLockedEntries(now)
	if got := basicScans.Load(); got != 1 {
		t.Fatalf("expected 1 coalesced basic scan for 3 launches, got %d", got)
	}
	if got := enrichCalls.Load(); got != 4 {
		t.Fatalf("expected only 4 candidate enrich calls out of 500 procs, got %d (%v)", got, enrichedPIDs)
	}
	for pid := range enrichedPIDs {
		if pid >= 1000 {
			t.Fatalf("unrelated PID %d was unexpectedly enriched", pid)
		}
	}

	// Steady idle ticks: verify adaptive backoff reaches 500ms and ZERO new
	// enrich calls occur while the process trees remain unchanged.
	wantSteps := []time.Duration{40 * time.Millisecond, 80 * time.Millisecond, 200 * time.Millisecond, 500 * time.Millisecond, 500 * time.Millisecond}
	for _, d := range wantSteps {
		now = now.Add(d)
		hub.scanDueLockedEntries(now)
	}
	if got := basicScans.Load(); got != int64(1+len(wantSteps)) {
		t.Fatalf("expected %d bounded coalesced scans over steady window, got %d", 1+len(wantSteps), got)
	}
	if got := enrichCalls.Load(); got != 4 {
		t.Fatalf("expected 0 redundant enrich calls on steady idle ticks, total=%d", got)
	}

	// Verify nextDue backed off to 500ms.
	hub.mu.Lock()
	for _, wl := range hub.launches {
		if gotDelay := wl.nextDue.Sub(now); gotDelay != 500*time.Millisecond {
			t.Fatalf("expected steady backoff 500ms, got %v (step=%d)", gotDelay, wl.step)
		}
	}
	hub.mu.Unlock()

	// Now launch 0 spawns a separate-session SIP child (PID 2001, PGID 2001):
	// only the new child is enriched (others hit cache), it gets pinned, and
	// launch 0's backoff resets to 20ms while idle launches 1 & 2 stay at 500ms.
	table = append(table, lineageProcessInfo{
		PID: 2001, PPID: 601, PGID: 2001, StartToken: "1700400002.000000",
		Name: "sleep", EnvReadFailed: true,
	})
	now = now.Add(500 * time.Millisecond)
	hub.scanDueLockedEntries(now)
	if got := enrichCalls.Load(); got != 5 {
		t.Fatalf("expected exactly 1 new enrich call for new child 2001 (total 5), got %d", got)
	}
	foundPinned := false
	for _, e := range store.snapshotEntries() {
		if e.PID == 2001 && e.OperationID == "op-0" {
			foundPinned = true
		}
	}
	if !foundPinned {
		t.Fatalf("expected separate-session child 2001 to be pinned under op-0, entries=%+v", store.snapshotEntries())
	}
	hub.mu.Lock()
	if gotDelay := hub.launches[leases[0]].nextDue.Sub(now); gotDelay != 20*time.Millisecond {
		t.Fatalf("expected changed launch 0 backoff to reset to 20ms, got %v", gotDelay)
	}
	if gotDelay := hub.launches[leases[1]].nextDue.Sub(now); gotDelay != 500*time.Millisecond {
		t.Fatalf("expected unchanged launch 1 backoff to stay 500ms, got %v", gotDelay)
	}
	hub.mu.Unlock()
}
