//go:build darwin || linux

package process

import (
	"slices"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// TestR6P1_4_OrphanProvenancePropagatesTransitivelyAndRevokesEntireChainOnTaint
// reproduces Codex R6 P1-4: when round 1 admits orphan 700, round 2 discovers
// child 701 of 700 in a separate PGID, and round 3 drains/taints the original
// PGID, BOTH 700 and 701 must be atomically revoked (while an independently
// 4-field launch-tagged process 702 stays preserved).
func TestR6P1_4_OrphanProvenancePropagatesTransitivelyAndRevokesEntireChainOnTaint(t *testing.T) {
	store := &lineageRegistryStore{
		dir:     t.TempDir(),
		entries: make(map[string]lineageRegistryEntry),
		probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
	}
	guard := newLaunchGuardState()
	tags := LineageTags{
		OperationID:    "op-r6-p1-4",
		LaunchID:       "launch-r6-p1-4",
		DaemonInstance: "inst-r6-p1-4",
		DaemonPID:      500,
	}
	daemon := lineageProcessInfo{PID: 500, PPID: 1, PGID: 500, StartToken: "1600000000.000000", Name: "linger-daemon"}
	orph := lineageProcessInfo{PID: 700, PPID: 1, PGID: 601, StartToken: "1700500000.000000", Name: "sleep", EnvReadFailed: true}
	desc := lineageProcessInfo{PID: 701, PPID: 700, PGID: 701, StartToken: "1700600000.000000", Name: "sleep", EnvReadFailed: true}
	indep := lineageProcessInfo{
		PID: 702, PPID: 700, PGID: 702, StartToken: "1700650000.000000", Name: "worker",
		Env: map[string]string{
			EnvManaged:        "1",
			EnvDaemonInstance: "inst-r6-p1-4",
			EnvDaemonPID:      "500",
			EnvOperationID:    "op-r6-p1-4",
			EnvLaunchID:       "launch-r6-p1-4",
		},
	}

	snap := func(ps ...lineageProcessInfo) {
		snapshotLaunchDescendantsFromSnapshotWithGuard(
			601, 601, "1700000000.000000", true, tags, 500,
			append([]lineageProcessInfo{daemon}, ps...),
			store, func(int, string, []int) bool { return false }, guard, true,
		)
	}

	// Round 1: admit orphan 700 via one-time orphan sweep.
	snap(orph)
	// Round 2: discover unreadable child 701 (separate PGID) and independently
	// 4-field launch-tagged child 702 under 700.
	snap(orph, desc, indep)
	// Round 3: original PGID 601 drains -> taints guard and must revoke 700 AND 701,
	// while keeping independently proven 702.
	desc.PPID = 1
	indep.PPID = 1
	snap(desc, indep)

	if !store.isLaunchGuardTainted(guard) {
		t.Fatal("expected guard to be tainted after PGID drain")
	}
	entries := store.snapshotEntries()
	if len(entries) != 1 || entries[0].PID != 702 {
		t.Fatalf("expected only independently proven PID 702 after taint revocation, got %+v", entries)
	}

	tracked := registryEntriesAsTracked(entries)
	sel := selectLaunchLineageTargetsWith("launch-r6-p1-4", "op-r6-p1-4", 0, "", "inst-r6-p1-4", 500, tracked, nil, nil)
	matched, _ := sel([]lineageProcessInfo{daemon, desc, indep}, map[int]lineageProcessInfo{500: daemon, 701: desc, 702: indep}, map[int]bool{})
	if _, ok := matched[701]; ok {
		t.Fatalf("orphan-derived descendant 701 still selected after taint: %+v", matched)
	}
	if recheckLaunchLiveProcess(desc, nil, "launch-r6-p1-4", "op-r6-p1-4", 0, "", "inst-r6-p1-4", 500, nil, tracked, nil) {
		t.Fatal("recheckLaunchLiveProcess still authorized revoked orphan descendant 701")
	}
	if _, ok := matched[702]; !ok {
		t.Fatalf("independently proven 702 was wrongly dropped: %+v", matched)
	}
}

// TestR6P1_5_GroupSignalingEnforcesAllFourLaunchIdentityFields reproduces
// Codex R6 P1-5: when a lease carries a non-empty LaunchID, group signaling
// and ownership proof must strictly require ALL 4 fields (DaemonInstance,
// DaemonPID, OperationID, LaunchID) and reject any target missing even one.
func TestR6P1_5_GroupSignalingEnforcesAllFourLaunchIdentityFields(t *testing.T) {
	const (
		daemonPID = 500
		rootPID   = 601
	)
	tags := LineageTags{
		DaemonPID:      daemonPID,
		DaemonInstance: "inst-r6-p1-5",
		OperationID:    "op-r6-p1-5",
		LaunchID:       "lid-r6-p1-5",
	}
	daemonProc := lineageProcessInfo{PID: daemonPID, PGID: daemonPID, PPID: 1, Name: "linger-daemon", StartToken: "1600000000.000000"}

	for _, missingKey := range []string{EnvDaemonInstance, EnvLaunchID, EnvOperationID, EnvDaemonPID} {
		t.Run("missing_"+missingKey, func(t *testing.T) {
			p := lineageProcessInfo{
				PID:        700,
				PGID:       rootPID,
				PPID:       1,
				Name:       "worker",
				StartToken: "1700000100.000000",
				Env: map[string]string{
					EnvManaged:        "1",
					EnvDaemonInstance: "inst-r6-p1-5",
					EnvDaemonPID:      "500",
					EnvOperationID:    "op-r6-p1-5",
					EnvLaunchID:       "lid-r6-p1-5",
				},
			}
			delete(p.Env, missingKey)

			if hasProvenOwnerIdentity(p, rootPID, "", tags.OperationID, tags.LaunchID, tags.DaemonInstance, daemonPID, true, nil) {
				t.Fatalf("hasProvenOwnerIdentity returned true with missing %s", missingKey)
			}

			byPID := map[int]lineageProcessInfo{daemonPID: daemonProc, 700: p}
			var signals []int
			ops := groupSignalOps{
				selfPID:              daemonPID,
				snapshot:             func() ([]lineageProcessInfo, error) { return []lineageProcessInfo{daemonProc, p}, nil },
				inspectPID:           func(pid int) (lineageProcessInfo, bool) { info, ok := byPID[pid]; return info, ok },
				probe:                func(int, string) ProcessProbeStatus { return ProbeAlive },
				snapshotRegistryWith: func(f func([]TrackedLineageEntry)) { f(nil) },
				activeOps:            func() map[string]bool { return map[string]bool{tags.OperationID: true} },
				isProtectedResident:  func(int, string, []int) bool { return false },
				liveResidentPIDs:     func() []int { return nil },
				killGroup:            func(int, syscall.Signal) error { t.Fatal("unexpected whole-group kill"); return nil },
				killPID:              func(pid int, _ syscall.Signal) error { signals = append(signals, pid); return nil },
			}
			if err := signalOwnedGroupWith(rootPID, syscall.SIGTERM, rootPID, "", true, tags, ops); err != nil {
				t.Fatalf("signalOwnedGroupWith: %v", err)
			}
			if len(signals) != 0 {
				t.Fatalf("missing %s still sent signals %v", missingKey, signals)
			}
		})
	}
}

// TestR6P2_3_EpollWaitWithDeadlineShrinksTimeoutAcrossRepeatedEINTR reproduces
// Codex R6 P2-3: repeated EINTR interrupts must shrink the remaining timeout
// against an absolute monotonic deadline and return (0, nil) once expired.
func TestR6P2_3_EpollWaitWithDeadlineShrinksTimeoutAcrossRepeatedEINTR(t *testing.T) {
	now := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	var gotTimeouts []int
	n, err := epollWaitWithDeadline(
		func() time.Time { return now },
		func(msec int) (int, error) {
			gotTimeouts = append(gotTimeouts, msec)
			now = now.Add(20 * time.Millisecond)
			return -1, unix.EINTR
		},
		50,
	)
	if err != nil || n != 0 {
		t.Fatalf("epollWaitWithDeadline = (%d, %v), want (0, nil)", n, err)
	}
	want := []int{50, 30, 10}
	if !slices.Equal(gotTimeouts, want) {
		t.Fatalf("EINTR retry timeouts = %v, want %v", gotTimeouts, want)
	}
}

// TestR6P2_4_PollingHubRejectsRetiredGuardDuringFallbackHandoff reproduces
// Codex R6 P2-4: if Release/retireLaunchGuard runs concurrently while a launch
// is being registered onto the polling hub during fallback handoff, the hub
// must not retain the retired lease.
func TestR6P2_4_PollingHubRejectsRetiredGuardDuringFallbackHandoff(t *testing.T) {
	hub := newLaunchWatcherHub()
	hub.running = true // Prevent background loop start in pure handoff unit test.

	lease := &ownership{started: true, launchID: "launch-r6-fallback"}
	guard := newLaunchGuardState()
	var once sync.Once
	hub.now = func() time.Time {
		once.Do(func() {
			hub.unregister(lease)
			lineageRegistry.retireLaunchGuard(guard)
		})
		return time.Now()
	}

	hub.register(lease, 601, 601, "1700000000.000000", LineageTags{
		OperationID: "op-r6-fallback",
		LaunchID:    "launch-r6-fallback",
	}, guard)

	hub.mu.Lock()
	remaining := len(hub.launches)
	hub.mu.Unlock()
	if !guard.isRetired() || remaining != 0 {
		t.Fatalf("retired lease leaked onto polling hub: retired=%v leases=%d", guard.isRetired(), remaining)
	}
}
