//go:build darwin || linux

package process

import (
	"context"
	"errors"
	"os/exec"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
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

	t.Run("r11_f6_failed_sigstop_on_live_or_uncertain_parent_aborts_before_killing_children_and_rolls_back", func(t *testing.T) {
		for _, tc := range []struct {
			name         string
			midInspectOK bool
			midProbe     ProcessProbeStatus
			wantAbort    bool
		}{
			{name: "live_parent_aborts", midInspectOK: true, midProbe: ProbeAlive, wantAbort: true},
			{name: "uncertain_parent_aborts", midInspectOK: false, midProbe: ProbeUnknown, wantAbort: true},
			{name: "confirmed_exited_parent_proceeds", midInspectOK: false, midProbe: ProbeExited, wantAbort: false},
		} {
			t.Run(tc.name, func(t *testing.T) {
				var events []sigEvent
				midStopAttempted := false
				ops := groupSignalOps{
					selfPID: selfPID,
					snapshotStatus: func() (lineageSnapshotResult, error) {
						return lineageSnapshotResult{processes: allProcs, incomplete: true}, nil
					},
					inspectPID: func(pid int) (lineageProcessInfo, bool) {
						if pid == midParent && midStopAttempted && !tc.midInspectOK {
							return lineageProcessInfo{}, false
						}
						p, ok := byPID[pid]
						return p, ok
					},
					probe: func(pid int, _ string) ProcessProbeStatus {
						if pid == midParent && midStopAttempted {
							return tc.midProbe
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
						if pid == midParent && sig == syscall.SIGSTOP {
							midStopAttempted = true
							return syscall.EPERM
						}
						return nil
					},
				}

				err := signalOwnedGroupWith(rootPID, syscall.SIGKILL, rootPID, procRoot.StartToken, true, tags, ops)
				if tc.wantAbort {
					if !errors.Is(err, ErrCleanupUnconfirmed) || !errors.Is(err, errParentFreezeFailed) {
						t.Fatalf("expected ErrCleanupUnconfirmed + errParentFreezeFailed, got %v", err)
					}
					for _, ev := range events {
						if ev.sig == syscall.SIGKILL {
							t.Fatalf("must NOT send SIGKILL to any child after failed parent SIGSTOP: events=%+v", events)
						}
					}
					if !slices.Contains(events, sigEvent{pid: rootPID, sig: syscall.SIGCONT}) {
						t.Fatalf("earlier stopped root %d must be rolled back with SIGCONT: events=%+v", rootPID, events)
					}
				} else {
					if err != nil {
						t.Fatalf("confirmed exited parent should proceed cleanly, got %v", err)
					}
					if !slices.Contains(events, sigEvent{pid: deepLeaf, sig: syscall.SIGKILL}) {
						t.Fatalf("expected deepLeaf to be killed once midParent confirmed exited: events=%+v", events)
					}
				}
			})
		}
	})

	t.Run("r11_f6_enumeration_error_fallback_orders_and_freezes_or_rejects_unverifiable_tree", func(t *testing.T) {
		entries := []TrackedLineageEntry{
			{PID: rootPID, StartToken: procRoot.StartToken, OperationID: opA, LaunchID: launchA, DaemonInstance: instID, DaemonPID: selfPID},
			{PID: shallowLeaf, StartToken: procShallow.StartToken, OperationID: opA, LaunchID: launchA, DaemonInstance: instID, DaemonPID: selfPID},
			{PID: midParent, StartToken: procMid.StartToken, OperationID: opA, LaunchID: launchA, DaemonInstance: instID, DaemonPID: selfPID},
			{PID: deepLeaf, StartToken: procDeep.StartToken, OperationID: opA, LaunchID: launchA, DaemonInstance: instID, DaemonPID: selfPID},
		}

		t.Run("verifiable_tree_sigkill_freezes_parents_and_kills_leaves_first", func(t *testing.T) {
			var events []sigEvent
			ops := groupSignalOps{
				selfPID: selfPID,
				snapshotStatus: func() (lineageSnapshotResult, error) {
					return lineageSnapshotResult{incomplete: true}, errors.New("sysctl failed")
				},
				inspectPID: func(pid int) (lineageProcessInfo, bool) {
					p, ok := byPID[pid]
					return p, ok
				},
				probe:                   func(int, string) ProcessProbeStatus { return ProbeAlive },
				snapshotRegistryWith:    func(fn func([]TrackedLineageEntry)) { fn(entries) },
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
				t.Fatalf("verifiable fallback tree failed: %v", err)
			}
			want := []sigEvent{
				{pid: rootPID, sig: syscall.SIGSTOP},
				{pid: midParent, sig: syscall.SIGSTOP},
				{pid: deepLeaf, sig: syscall.SIGKILL},
				{pid: midParent, sig: syscall.SIGKILL},
				{pid: shallowLeaf, sig: syscall.SIGKILL},
				{pid: rootPID, sig: syscall.SIGKILL},
			}
			if !slices.Equal(events, want) {
				t.Fatalf("unexpected fallback signal order:\ngot:  %+v\nwant: %+v", events, want)
			}
		})

		t.Run("unpinned_live_parent_in_pgid_aborts_sigkill_without_killing_child", func(t *testing.T) {
			// Only deepLeaf is pinned; midParent (live in same PGID) is NOT pinned.
			partialEntries := []TrackedLineageEntry{
				{PID: deepLeaf, StartToken: procDeep.StartToken, OperationID: opA, LaunchID: launchA, DaemonInstance: instID, DaemonPID: selfPID},
			}
			var events []sigEvent
			ops := groupSignalOps{
				selfPID: selfPID,
				snapshotStatus: func() (lineageSnapshotResult, error) {
					return lineageSnapshotResult{incomplete: true}, errors.New("sysctl failed")
				},
				inspectPID: func(pid int) (lineageProcessInfo, bool) {
					p, ok := byPID[pid]
					return p, ok
				},
				probe:                   func(int, string) ProcessProbeStatus { return ProbeAlive },
				snapshotRegistryWith:    func(fn func([]TrackedLineageEntry)) { fn(partialEntries) },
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
			// Pass empty rootStartToken so rootPID is not in candidates either.
			err := signalOwnedGroupWith(rootPID, syscall.SIGKILL, rootPID, "", true, tags, ops)
			if !errors.Is(err, ErrCleanupUnconfirmed) || !errors.Is(err, errParentFreezeFailed) {
				t.Fatalf("expected ErrCleanupUnconfirmed + errParentFreezeFailed on unverifiable parent tree, got %v", err)
			}
			if len(events) != 0 {
				t.Fatalf("must not kill child under unpinned live parent in PGID, got events=%+v", events)
			}
		})

		t.Run("sigterm_under_enumeration_error_stays_unchanged_without_sigstop", func(t *testing.T) {
			var events []sigEvent
			ops := groupSignalOps{
				selfPID: selfPID,
				snapshotStatus: func() (lineageSnapshotResult, error) {
					return lineageSnapshotResult{incomplete: true}, errors.New("sysctl failed")
				},
				inspectPID: func(pid int) (lineageProcessInfo, bool) {
					p, ok := byPID[pid]
					return p, ok
				},
				probe:                   func(int, string) ProcessProbeStatus { return ProbeAlive },
				snapshotRegistryWith:    func(fn func([]TrackedLineageEntry)) { fn(entries) },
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
				t.Fatalf("SIGTERM under enumeration error failed: %v", err)
			}
			for _, ev := range events {
				if ev.sig == syscall.SIGSTOP || ev.sig == syscall.SIGCONT {
					t.Fatalf("SIGTERM must never send SIGSTOP/SIGCONT: %+v", events)
				}
			}
			if len(events) != 4 {
				t.Fatalf("expected 4 SIGTERM deliveries, got %+v", events)
			}
		})
	})
}

// TestR11F7_RunCancellationPreservesFailedResumeErrorAndReturnsBounded verifies
// Codex R11 F7 at the caller level (Run/Wait): when cancellation triggers
// per-PID SIGKILL on a multi-process tree and the root is successfully stopped
// with SIGSTOP but both SIGKILL and SIGCONT rollback fail on the root:
//  1. Run returns in bounded time (never hangs indefinitely on cmd.Wait()),
//  2. Run preserves errors.Is(err, errStoppedProcessResumeFailed) and ErrCleanupUnconfirmed,
//  3. Ownership is retained in launches (not released prematurely) until the
//     stopped process actually drains, and a later clean pass never drops stopErr.
func TestR11F7_RunCancellationPreservesFailedResumeErrorAndReturnsBounded(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not found")
	}

	for _, withCmdCancel := range []bool{false, true} {
		name := "plain_Command"
		if withCmdCancel {
			name = "CommandContext"
		}
		t.Run(name, func(t *testing.T) {
			var (
				blockMu       sync.Mutex
				blockRootKill = true
				targetRootPID atomic.Int64
			)
			groupSignalOpsMu.Lock()
			prevOverride := groupSignalOpsOverride
			groupSignalOpsOverride = func() groupSignalOps {
				ops := defaultGroupSignalOps()
				origSnap := ops.snapshotStatus
				ops.snapshotStatus = func() (lineageSnapshotResult, error) {
					res, err := origSnap()
					res.incomplete = true // Force per-PID leaves-first + SIGSTOP freeze.
					return res, err
				}
				origAtomic := ops.signalAtomic
				ops.signalAtomic = func(pid int, expectedStartToken string, sig syscall.Signal, runCritical func(send func() bool) bool) bool {
					blockMu.Lock()
					blocking := blockRootKill && int64(pid) == targetRootPID.Load()
					blockMu.Unlock()
					if blocking && (sig == syscall.SIGKILL || sig == syscall.SIGCONT) {
						return false
					}
					return origAtomic(pid, expectedStartToken, sig, runCritical)
				}
				return ops
			}
			groupSignalOpsMu.Unlock()
			t.Cleanup(func() {
				blockMu.Lock()
				blockRootKill = false
				blockMu.Unlock()
				groupSignalOpsMu.Lock()
				groupSignalOpsOverride = prevOverride
				groupSignalOpsMu.Unlock()
			})

			runCtx, cancel := context.WithCancel(t.Context())
			defer cancel()

			// Both parent and child ignore SIGTERM so cancellation reaches the
			// SIGKILL per-PID parent-freeze path with >= 2 live eligible processes.
			script := `
import os, signal, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
p = os.fork()
if p == 0:
    time.sleep(30)
    os._exit(0)
os.waitpid(p, 0)
time.sleep(30)
`
			var cmd *exec.Cmd
			if withCmdCancel {
				cmd = exec.CommandContext(runCtx, py, "-c", script)
			} else {
				cmd = exec.Command(py, "-c", script)
			}

			done := make(chan error, 1)
			startedAt := make(chan int, 1)
			go func() {
				go func() {
					for range 2000 {
						if v, ok := launches.Load(cmd); ok {
							lease := v.(*ownership)
							lease.mu.Lock()
							pid := lease.lineageRootPID
							started := lease.started
							lease.mu.Unlock()
							if started && cmd.Process != nil {
								if pid <= 1 {
									pid = cmd.Process.Pid
								}
								startedAt <- pid
								return
							}
						}
						time.Sleep(time.Millisecond)
					}
				}()
				done <- Run(runCtx, cmd, 2500*time.Millisecond)
			}()

			var rootPID int
			select {
			case rootPID = <-startedAt:
			case <-time.After(3 * time.Second):
				cancel()
				t.Fatal("command never started")
			}
			// Wait until the forked python child appears in root's PGID.
			childStarted := false
			for range 2000 {
				if snap, snapErr := snapshotLineageProcessesWithStatus(); snapErr == nil {
					for _, proc := range snap.processes {
						if proc.PPID == rootPID && proc.PGID == rootPID {
							childStarted = true
							break
						}
					}
				}
				if childStarted {
					break
				}
				time.Sleep(5 * time.Millisecond)
			}
			if !childStarted {
				cancel()
				<-done
				t.Fatal("child process never appeared in root PGID")
			}
			targetRootPID.Store(int64(rootPID))

			cancelTime := time.Now()
			cancel()

			var runErr error
			select {
			case runErr = <-done:
			case <-time.After(4 * time.Second):
				blockMu.Lock()
				blockRootKill = false
				blockMu.Unlock()
				_ = syscall.Kill(-rootPID, syscall.SIGCONT)
				_ = syscall.Kill(-rootPID, syscall.SIGKILL)
				<-done
				t.Fatal("Run hung indefinitely waiting on permanently stopped root")
			}
			elapsed := time.Since(cancelTime)

			leaseAny, retained := launches.Load(cmd)

			// Restore signaling and terminate the stopped root so background
			// reaper drains cleanly without leaking processes or goroutines.
			blockMu.Lock()
			blockRootKill = false
			blockMu.Unlock()
			_ = syscall.Kill(-rootPID, syscall.SIGCONT)
			_ = syscall.Kill(-rootPID, syscall.SIGKILL)
			if retained {
				lease := leaseAny.(*ownership)
				for range 300 {
					lease.mu.Lock()
					doneRel := lease.released
					lease.mu.Unlock()
					if doneRel {
						break
					}
					time.Sleep(10 * time.Millisecond)
				}
			}

			if !errors.Is(runErr, errStoppedProcessResumeFailed) {
				t.Fatalf("expected Run to preserve errStoppedProcessResumeFailed (elapsed=%v), got %v", elapsed, runErr)
			}
			if !errors.Is(runErr, ErrCleanupUnconfirmed) {
				t.Fatalf("expected Run to preserve ErrCleanupUnconfirmed (elapsed=%v), got %v", elapsed, runErr)
			}
			if !retained {
				t.Fatal("expected Run to retain ownership lease while stopped root remained unresolved")
			}
		})
	}

	t.Run("later_clean_pass_never_drops_stopErr", func(t *testing.T) {
		var sigstopFailed atomic.Int32
		groupSignalOpsMu.Lock()
		prevOverride := groupSignalOpsOverride
		groupSignalOpsOverride = func() groupSignalOps {
			ops := defaultGroupSignalOps()
			origAtomic := ops.signalAtomic
			ops.signalAtomic = func(pid int, expectedStartToken string, sig syscall.Signal, runCritical func(send func() bool) bool) bool {
				if sig == syscall.SIGSTOP && sigstopFailed.Add(1) == 1 {
					return false
				}
				return origAtomic(pid, expectedStartToken, sig, runCritical)
			}
			return ops
		}
		groupSignalOpsMu.Unlock()
		t.Cleanup(func() {
			groupSignalOpsMu.Lock()
			groupSignalOpsOverride = prevOverride
			groupSignalOpsMu.Unlock()
		})

		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		// Root forks child1 -> grandchild in root's PGID and exits cleanly
		// while child1 and grandchild sleep briefly (500ms). Because root has
		// already exited, pass 0 enters deliverPerPIDOrderedSignals with
		// eligible=[grandchild, child1], fails SIGSTOP on child1 (recording
		// errParentFreezeFailed into stopErr), and then pass 1 kills child1 +
		// grandchild cleanly so WaitEmpty sees groupEmpty==true. Run MUST NOT
		// drop stopErr on the clean drain!
		dir := t.TempDir()
		script := `
import os, sys, time
d = sys.argv[1]
c1 = os.fork()
if c1 == 0:
    c2 = os.fork()
    if c2 == 0:
        with open(os.path.join(d, 'ready'), 'w') as f:
            f.write(str(os.getpid()))
        time.sleep(0.5)
        os._exit(0)
    os.waitpid(c2, 0)
    os._exit(0)
while not os.path.exists(os.path.join(d, 'ready')):
    time.sleep(0.001)
os._exit(0)
`
		cmd := exec.CommandContext(ctx, py, "-c", script, dir)
		err := Run(ctx, cmd, 500*time.Millisecond)
		if sigstopFailed.Load() == 0 {
			t.Fatalf("expected pass 0 per-PID SIGSTOP on child1 to be invoked; got err=%v", err)
		}
		if !errors.Is(err, errParentFreezeFailed) || !errors.Is(err, ErrCleanupUnconfirmed) {
			t.Fatalf("expected later clean pass to preserve errParentFreezeFailed + ErrCleanupUnconfirmed, got %v", err)
		}
		if leaseAny, still := launches.Load(cmd); still {
			lease := leaseAny.(*ownership)
			for range 200 {
				lease.mu.Lock()
				doneRel := lease.released
				lease.mu.Unlock()
				if doneRel {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
		}
	})
}
