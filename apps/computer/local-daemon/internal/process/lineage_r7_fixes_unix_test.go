//go:build darwin || linux

package process

import (
	"slices"
	"sync"
	"syscall"
	"testing"
	"time"
)

// TestR7P1_3_ConcurrentInvalidationBetweenSnapshotAndCommitNeverPromotesOrphanDescendant
// reproduces Codex R7 P1-3: invalidating a launch guard concurrently while a
// second scan snapshots entries + activeOps must never let orphan-derived
// descendant 701 (in its own PGID) get promoted and persisted as independent.
func TestR7P1_3_ConcurrentInvalidationBetweenSnapshotAndCommitNeverPromotesOrphanDescendant(t *testing.T) {
	store := &lineageRegistryStore{
		dir:     t.TempDir(),
		entries: make(map[string]lineageRegistryEntry),
		probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
	}
	g := newLaunchGuardState()
	tags := LineageTags{
		OperationID:    "op-r7-taint",
		LaunchID:       "lid-r7-taint",
		DaemonInstance: "inst-r7",
		DaemonPID:      500,
	}
	orphan := lineageProcessInfo{
		PID:           700,
		PPID:          1,
		PGID:          601,
		StartToken:    "1700500000.000000",
		Name:          "sleep",
		EnvReadFailed: true,
	}
	descendant := lineageProcessInfo{
		PID:           701,
		PPID:          700,
		PGID:          701,
		StartToken:    "1700600000.000000",
		Name:          "sleep",
		EnvReadFailed: true,
	}
	snap := func(ps ...lineageProcessInfo) {
		snapshotLaunchDescendantsFromSnapshotWithGuard(
			601,
			601,
			"1700000000.000000",
			true,
			tags,
			500,
			ps,
			store,
			func(int, string, []int) bool { return false },
			g,
			true,
		)
	}

	// Round 1: pin orphan 700.
	snap(orphan)
	if len(store.snapshotEntries()) != 1 {
		t.Fatalf("expected 1 initial orphan entry, got %d", len(store.snapshotEntries()))
	}

	// Pad registry with unrelated entries and trigger concurrent invalidation
	// right as activeOpsFn runs (previously raced between snapshotWithActiveOps
	// and snapshotOrphanKeys).
	for i := range 800 {
		e := lineageRegistryEntry{
			PID:            10000 + i,
			StartToken:     "1600000000.000000",
			DaemonPID:      500,
			DaemonInstance: "inst-r7",
			OperationID:    "other-op",
			LaunchID:       "other-launch",
			RecordedAt:     time.Now(),
		}
		store.entries[lineageEntryKey(e.PID, e.StartToken)] = e
	}

	var once sync.Once
	invDone := make(chan struct{})
	store.activeOpsFn = func() map[string]bool {
		once.Do(func() {
			go func() {
				store.invalidateLaunchGuard(g)
				close(invDone)
			}()
			time.Sleep(3 * time.Millisecond)
		})
		return nil
	}

	// Round 2: attempt to expand 700 -> 701 while invalidation runs concurrently.
	snap(orphan, descendant)
	<-invDone

	if !store.isLaunchGuardTainted(g) {
		t.Fatal("expected launch guard to be tainted")
	}
	var retained []int
	for _, entry := range store.snapshotEntries() {
		if entry.PID < 1000 {
			retained = append(retained, entry.PID)
		}
	}
	if len(retained) != 0 {
		t.Fatalf("concurrent invalidation left orphan-derived entries persisted: %v", retained)
	}
}

// TestR7P1_4_LiveRootGroupSignalingRequiresFourFieldProofForNonRootMembers
// reproduces Codex R7 P1-4: in a launch-scoped group with a live verified root,
// any non-root member missing ANY of the four identity fields (DaemonPID,
// DaemonInstance, LaunchID, OperationID) must block -pgid whole-group signaling
// and never be targeted by per-PID fallback.
func TestR7P1_4_LiveRootGroupSignalingRequiresFourFieldProofForNonRootMembers(t *testing.T) {
	tags := LineageTags{
		OperationID:    "op-r7-group",
		LaunchID:       "lid-r7-group",
		DaemonInstance: "inst-r7",
		DaemonPID:      500,
	}

	for _, missingKey := range []string{EnvDaemonPID, EnvDaemonInstance, EnvLaunchID, EnvOperationID} {
		t.Run("missing_"+missingKey, func(t *testing.T) {
			daemon := lineageProcessInfo{
				PID:        500,
				PGID:       500,
				PPID:       1,
				Name:       "linger-daemon",
				StartToken: "1700000000.000000",
			}
			root := lineageProcessInfo{
				PID:        601,
				PGID:       601,
				PPID:       500,
				StartToken: "1710000000.000000",
				Name:       "sleep",
				Env: map[string]string{
					EnvManaged:        "1",
					EnvDaemonPID:      "500",
					EnvDaemonInstance: "inst-r7",
					EnvOperationID:    "op-r7-group",
					EnvLaunchID:       "lid-r7-group",
				},
			}
			member := lineageProcessInfo{
				PID:        700,
				PGID:       601,
				PPID:       1,
				StartToken: "1710000001.000000",
				Name:       "sleep",
				Env: map[string]string{
					EnvManaged:        "1",
					EnvDaemonPID:      "500",
					EnvDaemonInstance: "inst-r7",
					EnvOperationID:    "op-r7-group",
					EnvLaunchID:       "lid-r7-group",
				},
			}
			delete(member.Env, missingKey)
			byPID := map[int]lineageProcessInfo{500: daemon, 601: root, 700: member}

			var hits []int
			ops := groupSignalOps{
				selfPID: 500,
				snapshot: func() ([]lineageProcessInfo, error) {
					return []lineageProcessInfo{daemon, root, member}, nil
				},
				inspectPID: func(pid int) (lineageProcessInfo, bool) {
					v, ok := byPID[pid]
					return v, ok
				},
				probe: func(int, string) ProcessProbeStatus { return ProbeAlive },
				snapshotRegistryWith: func(fn func([]TrackedLineageEntry)) {
					fn(nil)
				},
				activeOps: func() map[string]bool {
					return map[string]bool{"op-r7-group": true}
				},
				isProtectedResident: func(int, string, []int) bool { return false },
				liveResidentPIDs:    func() []int { return nil },
				killGroup: func(pg int, _ syscall.Signal) error {
					hits = append(hits, -pg)
					return nil
				},
				killPID: func(pid int, _ syscall.Signal) error {
					hits = append(hits, pid)
					return nil
				},
			}
			if err := signalOwnedGroupWith(601, syscall.SIGTERM, 601, root.StartToken, true, tags, ops); err != nil {
				t.Fatalf("signalOwnedGroupWith error: %v", err)
			}
			if !slices.Equal(hits, []int{601}) {
				t.Fatalf("missing %s: expected only verified root [601] to be signaled, got %v", missingKey, hits)
			}
		})
	}

	t.Run("legacy_operation_only_preserved_and_missing_instance_rejected", func(t *testing.T) {
		p := lineageProcessInfo{
			PID:        700,
			PGID:       601,
			PPID:       1,
			StartToken: "1710000001.000000",
			Name:       "sleep",
			Env: map[string]string{
				EnvManaged:        "1",
				EnvDaemonPID:      "500",
				EnvDaemonInstance: "inst-r7",
				EnvOperationID:    "op-r7-group",
			},
		}
		if !hasProvenOwnerIdentity(p, 601, "", "op-r7-group", "", "inst-r7", 500, true, nil) {
			t.Fatal("expected legacy operation-only identity with matching daemon instance/PID to succeed")
		}
		delete(p.Env, EnvDaemonInstance)
		if hasProvenOwnerIdentity(p, 601, "", "op-r7-group", "", "inst-r7", 500, true, nil) {
			t.Fatal("expected legacy identity missing daemon instance to be rejected")
		}
	})

	t.Run("unverified_group_per_pid_fallback_requires_exact_launch_and_instance", func(t *testing.T) {
		daemon := lineageProcessInfo{PID: 500, PGID: 500, PPID: 1, StartToken: "1700000000.000000"}
		member := lineageProcessInfo{PID: 700, PGID: 601, PPID: 1, StartToken: "1710000001.000000"}
		byPID := map[int]lineageProcessInfo{500: daemon, 700: member}
		entries := []TrackedLineageEntry{{
			PID:            700,
			StartToken:     member.StartToken,
			DaemonPID:      500,
			DaemonInstance: "inst-r7",
			OperationID:    "op-r7-group",
			LaunchID:       "", // Missing LaunchID must not match launch-scoped reap!
		}}
		var hits []int
		ops := groupSignalOps{
			selfPID: 500,
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				v, ok := byPID[pid]
				return v, ok
			},
			probe: func(int, string) ProcessProbeStatus { return ProbeAlive },
			snapshotRegistryWith: func(fn func([]TrackedLineageEntry)) {
				fn(entries)
			},
			activeOps:           func() map[string]bool { return map[string]bool{"op-r7-group": true} },
			isProtectedResident: func(int, string, []int) bool { return false },
			killPID: func(pid int, _ syscall.Signal) error {
				hits = append(hits, pid)
				return nil
			},
		}
		if err := signalUnverifiedGroupPerPID(601, syscall.SIGTERM, 601, "", "op-r7-group", "lid-r7-group", "inst-r7", 500, true, ops); err != nil {
			t.Fatalf("signalUnverifiedGroupPerPID error: %v", err)
		}
		if len(hits) != 0 {
			t.Fatalf("expected fallback to reject entry missing LaunchID, got signals %v", hits)
		}
	})
}

// TestR8P1_3_MissingOwnerOperationIDNeverActsAsWildcard verifies Codex R8
// P1-3: a launch-scoped lease with an empty OperationID must never match
// non-root members lacking OperationID in group signaling, per-PID fallback,
// independent env proof, or launch-scoped registry evaluation.
func TestR8P1_3_MissingOwnerOperationIDNeverActsAsWildcard(t *testing.T) {
	daemon := lineageProcessInfo{PID: 500, PGID: 500, PPID: 1, Name: "linger-daemon", StartToken: "1700000000.000000"}
	root := lineageProcessInfo{PID: 601, PGID: 601, PPID: 500, Name: "sleep", StartToken: "1710000000.000000"}
	member := lineageProcessInfo{
		PID:        700,
		PGID:       601,
		PPID:       1,
		Name:       "sleep",
		StartToken: "1710000001.000000",
		Env: map[string]string{
			EnvManaged:        "1",
			EnvDaemonPID:      "500",
			EnvDaemonInstance: "inst-r8",
			EnvLaunchID:       "lid-r8",
		},
	}
	tags := LineageTags{
		OperationID:    "",
		LaunchID:       "lid-r8",
		DaemonInstance: "inst-r8",
		DaemonPID:      500,
	}

	if hasIndependentLaunchEnvProof(member, tags, "inst-r8", 500) {
		t.Fatal("hasIndependentLaunchEnvProof accepted empty OperationID wildcard")
	}

	var hits []int
	ops := groupSignalOps{
		selfPID: 500,
		snapshot: func() ([]lineageProcessInfo, error) {
			return []lineageProcessInfo{daemon, root, member}, nil
		},
		inspectPID: func(pid int) (lineageProcessInfo, bool) {
			switch pid {
			case 500:
				return daemon, true
			case 601:
				return root, true
			case 700:
				return member, true
			default:
				return lineageProcessInfo{}, false
			}
		},
		probe: func(int, string) ProcessProbeStatus { return ProbeAlive },
		snapshotRegistryWith: func(fn func([]TrackedLineageEntry)) {
			fn([]TrackedLineageEntry{{
				PID:            700,
				StartToken:     member.StartToken,
				DaemonPID:      500,
				DaemonInstance: "inst-r8",
				LaunchID:       "lid-r8",
				OperationID:    "",
			}})
		},
		activeOps:           func() map[string]bool { return nil },
		isProtectedResident: func(int, string, []int) bool { return false },
		liveResidentPIDs:    func() []int { return nil },
		killGroup: func(pg int, _ syscall.Signal) error {
			hits = append(hits, -pg)
			return nil
		},
		killPID: func(pid int, _ syscall.Signal) error {
			hits = append(hits, pid)
			return nil
		},
	}

	if err := signalOwnedGroupWith(601, syscall.SIGTERM, 601, root.StartToken, true, tags, ops); err != nil {
		t.Fatalf("signalOwnedGroupWith error: %v", err)
	}
	if !slices.Equal(hits, []int{601}) {
		t.Fatalf("expected only verified root [601] to be signaled when owner OperationID is empty, got %v", hits)
	}

	hits = nil
	if err := signalUnverifiedGroupPerPID(601, syscall.SIGTERM, 601, "", tags.OperationID, tags.LaunchID, tags.DaemonInstance, tags.DaemonPID, true, ops); err != nil {
		t.Fatalf("signalUnverifiedGroupPerPID error: %v", err)
	}
	if len(hits) != 0 {
		t.Fatalf("expected per-PID fallback to send 0 signals when owner OperationID is empty, got %v", hits)
	}
}
