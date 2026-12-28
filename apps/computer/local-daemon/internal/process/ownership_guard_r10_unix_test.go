//go:build darwin || linux

package process

import (
	"errors"
	"slices"
	"strconv"
	"syscall"
	"testing"
)

// TestR10P2A_PerPIDSIGKILLFreezesActualParentsAndRollsBackSIGCONT verifies
// Codex R10 P2-A across both Darwin and Linux:
//  1. Default production ops enable parent freezing for per-PID SIGKILL while
//     mock ops without explicit freezeParentsForSIGKILL remain unchanged.
//  2. Only actual parents computed from verified parent->child edges receive
//     SIGSTOP (never shallow leaves in an asymmetric tree).
//  3. Failed SIGKILL on a stopped parent triggers verified SIGCONT rollback;
//     already-exited parents skip SIGCONT; failed SIGCONT surfaces an error.
//  4. SIGTERM never sends SIGSTOP or SIGCONT.
func TestR10P2A_PerPIDSIGKILLFreezesActualParentsAndRollsBackSIGCONT(t *testing.T) {
	const (
		selfPID     = 500
		instID      = "daemon-500-r10-p2a"
		opA         = "op-r10-p2a"
		launchA     = "launch-r10-p2a"
		rootPID     = 601
		shallowLeaf = 602 // depth 2, NO children — MUST NOT receive SIGSTOP!
		midParent   = 603 // depth 2, parent of 604 — MUST receive SIGSTOP!
		deepLeaf    = 604 // depth 3, NO children — MUST NOT receive SIGSTOP!
	)
	daemonPIDStr := strconv.Itoa(selfPID)
	mkEnv := func() map[string]string {
		return map[string]string{
			EnvManaged:        "1",
			EnvDaemonInstance: instID,
			EnvDaemonPID:      daemonPIDStr,
			EnvOperationID:    opA,
			EnvLaunchID:       launchA,
		}
	}
	procDaemon := lineageProcessInfo{PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "tok-500", Name: "linger-daemon"}
	procRoot := lineageProcessInfo{PID: rootPID, PPID: selfPID, PGID: rootPID, StartToken: "tok-601", Name: "sh", Env: mkEnv()}
	procShallow := lineageProcessInfo{PID: shallowLeaf, PPID: rootPID, PGID: rootPID, StartToken: "tok-602", Name: "shallow-leaf", Env: mkEnv()}
	procMid := lineageProcessInfo{PID: midParent, PPID: rootPID, PGID: rootPID, StartToken: "tok-603", Name: "mid-parent", Env: mkEnv()}
	procDeep := lineageProcessInfo{PID: deepLeaf, PPID: midParent, PGID: rootPID, StartToken: "tok-604", Name: "deep-leaf", Env: mkEnv()}
	allProcs := []lineageProcessInfo{procDaemon, procRoot, procShallow, procMid, procDeep}
	byPID := map[int]lineageProcessInfo{
		selfPID:     procDaemon,
		rootPID:     procRoot,
		shallowLeaf: procShallow,
		midParent:   procMid,
		deepLeaf:    procDeep,
	}
	tags := LineageTags{
		DaemonInstance: instID,
		DaemonPID:      selfPID,
		OperationID:    opA,
		LaunchID:       launchA,
	}

	type sigEvent struct {
		pid int
		sig syscall.Signal
	}

	t.Run("default_and_normalized_ops_enable_freeze_only_without_mock_hooks", func(t *testing.T) {
		if !defaultGroupSignalOps().freezeParentsForSIGKILL {
			t.Fatal("defaultGroupSignalOps must enable freezeParentsForSIGKILL")
		}
		if !normalizeGroupSignalOps(groupSignalOps{}).freezeParentsForSIGKILL {
			t.Fatal("normalizeGroupSignalOps(zero) must enable freezeParentsForSIGKILL")
		}
		withMock := normalizeGroupSignalOps(groupSignalOps{
			killPID: func(int, syscall.Signal) error { return nil },
		})
		if withMock.freezeParentsForSIGKILL {
			t.Fatal("normalizeGroupSignalOps must leave freezeParentsForSIGKILL=false when mock killPID is injected")
		}
	})

	t.Run("asymmetric_tree_freezes_only_actual_parents_not_shallow_leaf", func(t *testing.T) {
		var events []sigEvent
		ops := groupSignalOps{
			selfPID: selfPID,
			snapshotStatus: func() (lineageSnapshotResult, error) {
				// incomplete=true forces per-PID leaves-first delivery.
				return lineageSnapshotResult{processes: allProcs, incomplete: true}, nil
			},
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				p, ok := byPID[pid]
				return p, ok
			},
			probe:                   func(int, string) ProcessProbeStatus { return ProbeAlive },
			snapshotRegistryWith:    func(fn func([]TrackedLineageEntry)) { fn(nil) },
			activeOps:               func() map[string]bool { return map[string]bool{opA: true} },
			isProtectedResident:     func(int, string, []int) bool { return false },
			liveResidentPIDs:        func() []int { return nil },
			killGroup:               func(int, syscall.Signal) error { t.Fatal("unexpected killGroup"); return nil },
			freezeParentsForSIGKILL: true,
			killPID: func(pid int, sig syscall.Signal) error {
				events = append(events, sigEvent{pid: pid, sig: sig})
				return nil
			},
		}

		if err := signalOwnedGroupWith(rootPID, syscall.SIGKILL, rootPID, procRoot.StartToken, true, tags, ops); err != nil {
			t.Fatalf("signalOwnedGroupWith failed: %v", err)
		}

		want := []sigEvent{
			// Only actual parents (root 601, midParent 603) receive SIGSTOP top-down;
			// shallowLeaf 602 (depth 2, no children) and deepLeaf 604 MUST NOT be stopped.
			{pid: rootPID, sig: syscall.SIGSTOP},
			{pid: midParent, sig: syscall.SIGSTOP},
			// Leaves-first SIGKILL, root strictly last.
			{pid: deepLeaf, sig: syscall.SIGKILL},
			{pid: midParent, sig: syscall.SIGKILL},
			{pid: shallowLeaf, sig: syscall.SIGKILL},
			{pid: rootPID, sig: syscall.SIGKILL},
		}
		if !slices.Equal(events, want) {
			t.Fatalf("unexpected signal sequence:\ngot:  %+v\nwant: %+v", events, want)
		}
	})

	t.Run("failed_sigkill_triggers_sigcont_rollback", func(t *testing.T) {
		var events []sigEvent
		ops := groupSignalOps{
			selfPID: selfPID,
			snapshotStatus: func() (lineageSnapshotResult, error) {
				return lineageSnapshotResult{processes: allProcs, incomplete: true}, nil
			},
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				p, ok := byPID[pid]
				return p, ok
			},
			probe:                   func(int, string) ProcessProbeStatus { return ProbeAlive },
			snapshotRegistryWith:    func(fn func([]TrackedLineageEntry)) { fn(nil) },
			activeOps:               func() map[string]bool { return map[string]bool{opA: true} },
			isProtectedResident:     func(int, string, []int) bool { return false },
			liveResidentPIDs:        func() []int { return nil },
			killGroup:               func(int, syscall.Signal) error { t.Fatal("unexpected killGroup"); return nil },
			freezeParentsForSIGKILL: true,
			killPID: func(pid int, sig syscall.Signal) error {
				events = append(events, sigEvent{pid: pid, sig: sig})
				if pid == rootPID && sig == syscall.SIGKILL {
					return syscall.EPERM
				}
				return nil
			},
		}

		if err := signalOwnedGroupWith(rootPID, syscall.SIGKILL, rootPID, procRoot.StartToken, true, tags, ops); err != nil {
			t.Fatalf("expected clean SIGCONT rollback to succeed, got %v", err)
		}
		wantCont := sigEvent{pid: rootPID, sig: syscall.SIGCONT}
		if !slices.Contains(events, wantCont) {
			t.Fatalf("expected SIGCONT rollback for stopped root %d after failed SIGKILL, got %+v", rootPID, events)
		}
		if slices.Contains(events, sigEvent{pid: midParent, sig: syscall.SIGCONT}) {
			t.Fatalf("midParent %d received confirmed SIGKILL and must not receive SIGCONT: %+v", midParent, events)
		}
	})

	t.Run("exited_stopped_parent_skips_sigcont_without_error", func(t *testing.T) {
		var events []sigEvent
		rootGone := false
		ops := groupSignalOps{
			selfPID: selfPID,
			snapshotStatus: func() (lineageSnapshotResult, error) {
				return lineageSnapshotResult{processes: allProcs, incomplete: true}, nil
			},
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				if pid == rootPID && rootGone {
					return lineageProcessInfo{}, false
				}
				p, ok := byPID[pid]
				return p, ok
			},
			probe: func(pid int, _ string) ProcessProbeStatus {
				if pid == rootPID && rootGone {
					return ProbeExited
				}
				return ProbeAlive
			},
			snapshotRegistryWith:    func(fn func([]TrackedLineageEntry)) { fn(nil) },
			activeOps:               func() map[string]bool { return map[string]bool{opA: true} },
			isProtectedResident:     func(int, string, []int) bool { return false },
			liveResidentPIDs:        func() []int { return nil },
			killGroup:               func(int, syscall.Signal) error { t.Fatal("unexpected killGroup"); return nil },
			freezeParentsForSIGKILL: true,
			killPID: func(pid int, sig syscall.Signal) error {
				events = append(events, sigEvent{pid: pid, sig: sig})
				if pid == shallowLeaf && sig == syscall.SIGKILL {
					rootGone = true
				}
				return nil
			},
		}

		if err := signalOwnedGroupWith(rootPID, syscall.SIGKILL, rootPID, procRoot.StartToken, true, tags, ops); err != nil {
			t.Fatalf("expected nil when stopped parent exited before SIGKILL, got %v", err)
		}
		if slices.Contains(events, sigEvent{pid: rootPID, sig: syscall.SIGCONT}) {
			t.Fatalf("already-exited parent %d must not receive SIGCONT: %+v", rootPID, events)
		}
	})

	t.Run("failed_sigcont_rollback_surfaces_error", func(t *testing.T) {
		ops := groupSignalOps{
			selfPID: selfPID,
			snapshotStatus: func() (lineageSnapshotResult, error) {
				return lineageSnapshotResult{processes: allProcs, incomplete: true}, nil
			},
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				p, ok := byPID[pid]
				return p, ok
			},
			probe:                   func(int, string) ProcessProbeStatus { return ProbeAlive },
			snapshotRegistryWith:    func(fn func([]TrackedLineageEntry)) { fn(nil) },
			activeOps:               func() map[string]bool { return map[string]bool{opA: true} },
			isProtectedResident:     func(int, string, []int) bool { return false },
			liveResidentPIDs:        func() []int { return nil },
			killGroup:               func(int, syscall.Signal) error { t.Fatal("unexpected killGroup"); return nil },
			freezeParentsForSIGKILL: true,
			killPID: func(pid int, sig syscall.Signal) error {
				if pid == rootPID && (sig == syscall.SIGKILL || sig == syscall.SIGCONT) {
					return syscall.EPERM
				}
				return nil
			},
		}

		err := signalOwnedGroupWith(rootPID, syscall.SIGKILL, rootPID, procRoot.StartToken, true, tags, ops)
		if !errors.Is(err, errStoppedProcessResumeFailed) || !errors.Is(err, syscall.EPERM) {
			t.Fatalf("expected error wrapping errStoppedProcessResumeFailed and EPERM, got %v", err)
		}
	})

	t.Run("sigterm_never_sends_sigstop_or_sigcont", func(t *testing.T) {
		var events []sigEvent
		ops := groupSignalOps{
			selfPID: selfPID,
			snapshotStatus: func() (lineageSnapshotResult, error) {
				return lineageSnapshotResult{processes: allProcs, incomplete: true}, nil
			},
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				p, ok := byPID[pid]
				return p, ok
			},
			probe:                   func(int, string) ProcessProbeStatus { return ProbeAlive },
			snapshotRegistryWith:    func(fn func([]TrackedLineageEntry)) { fn(nil) },
			activeOps:               func() map[string]bool { return map[string]bool{opA: true} },
			isProtectedResident:     func(int, string, []int) bool { return false },
			liveResidentPIDs:        func() []int { return nil },
			killGroup:               func(int, syscall.Signal) error { t.Fatal("unexpected killGroup"); return nil },
			freezeParentsForSIGKILL: true,
			killPID: func(pid int, sig syscall.Signal) error {
				events = append(events, sigEvent{pid: pid, sig: sig})
				return nil
			},
		}

		if err := signalOwnedGroupWith(rootPID, syscall.SIGTERM, rootPID, procRoot.StartToken, true, tags, ops); err != nil {
			t.Fatalf("SIGTERM failed: %v", err)
		}
		for _, ev := range events {
			if ev.sig == syscall.SIGSTOP || ev.sig == syscall.SIGCONT {
				t.Fatalf("SIGTERM must never send SIGSTOP/SIGCONT, got %+v", events)
			}
		}
	})
}
