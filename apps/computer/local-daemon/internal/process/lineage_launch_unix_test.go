//go:build darwin || linux

package process

import (
	"slices"
	"strconv"
	"syscall"
	"testing"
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
