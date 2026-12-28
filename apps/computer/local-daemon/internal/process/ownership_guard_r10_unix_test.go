//go:build darwin || linux

package process

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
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

		err := signalOwnedGroupWith(rootPID, syscall.SIGKILL, rootPID, procRoot.StartToken, true, tags, ops)
		if !errors.Is(err, ErrCleanupUnconfirmed) || !errors.Is(err, errSignalDeliveryFailed) {
			t.Fatalf("expected failed SIGKILL on live root to report ErrCleanupUnconfirmed + errSignalDeliveryFailed, got %v", err)
		}
		if errors.Is(err, errStoppedProcessResumeFailed) {
			t.Fatalf("expected clean SIGCONT rollback not to report errStoppedProcessResumeFailed, got %v", err)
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
				ops.signalAtomic = func(pid int, expectedStartToken string, sig syscall.Signal, runCritical func(send func() error) (bool, error)) (bool, error) {
					blockMu.Lock()
					blocking := blockRootKill && int64(pid) == targetRootPID.Load()
					blockMu.Unlock()
					if blocking && (sig == syscall.SIGKILL || sig == syscall.SIGCONT) {
						return false, nil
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
			ops.signalAtomic = func(pid int, expectedStartToken string, sig syscall.Signal, runCritical func(send func() error) (bool, error)) (bool, error) {
				if sig == syscall.SIGSTOP && sigstopFailed.Add(1) == 1 {
					return false, nil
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

// TestR12F6_IncompleteSnapshotNilErrorVerifiesMissingSameGroupParentBeforeSIGKILL
// verifies Codex R12 #5 (F6): an incomplete snapshot with err == nil must still
// complete missing ancestor chains via inspectPID and refuse leaf SIGKILL when
// an omitted live same-group parent cannot be verified and frozen, while leaving
// SIGTERM's no-freeze path unchanged.
func TestR12F6_IncompleteSnapshotNilErrorVerifiesMissingSameGroupParentBeforeSIGKILL(t *testing.T) {
	root := lineageProcessInfo{PID: 601, PPID: 1, PGID: 601, StartToken: "r", Name: "root", Env: map[string]string{}}
	mid := lineageProcessInfo{PID: 603, PPID: 601, PGID: 601, StartToken: "m", Name: "middle", Env: map[string]string{}}
	leaf := lineageProcessInfo{PID: 604, PPID: 603, PGID: 601, StartToken: "l", Name: "leaf", Env: map[string]string{}}
	full := map[int]lineageProcessInfo{601: root, 603: mid, 604: leaf}

	t.Run("SIGKILL_aborts_before_leaf_kill_when_middle_parent_omitted", func(t *testing.T) {
		var events []string
		ops := groupSignalOps{
			selfPID: 500,
			snapshotStatus: func() (lineageSnapshotResult, error) {
				return lineageSnapshotResult{incomplete: true, processes: []lineageProcessInfo{root, leaf}}, nil
			},
			inspectPID:              func(pid int) (lineageProcessInfo, bool) { p, ok := full[pid]; return p, ok },
			snapshotRegistryWith:    func(f func([]TrackedLineageEntry)) { f(nil) },
			activeOps:               func() map[string]bool { return nil },
			isProtectedResident:     func(int, string, []int) bool { return false },
			liveResidentPIDs:        func() []int { return nil },
			freezeParentsForSIGKILL: true,
			killGroup:               func(int, syscall.Signal) error { t.Fatal("unexpected group signal"); return nil },
			killPID: func(pid int, s syscall.Signal) error {
				events = append(events, fmt.Sprintf("%d:%d", pid, s))
				return nil
			},
		}
		err := signalOwnedGroupWith(601, syscall.SIGKILL, 601, "r", false, LineageTags{}, ops)
		if !errors.Is(err, ErrCleanupUnconfirmed) || !errors.Is(err, errParentFreezeFailed) {
			t.Fatalf("expected ErrCleanupUnconfirmed + errParentFreezeFailed, got %v (signals=%v)", err, events)
		}
		if len(events) != 0 {
			t.Fatalf("expected zero signals before freezing missing middle parent, got %v", events)
		}
	})

	t.Run("SIGTERM_preserves_no_freeze_behavior_on_incomplete_snapshot", func(t *testing.T) {
		var signals []syscall.Signal
		ops := groupSignalOps{
			selfPID: 500,
			snapshotStatus: func() (lineageSnapshotResult, error) {
				return lineageSnapshotResult{incomplete: true, processes: []lineageProcessInfo{root, leaf}}, nil
			},
			inspectPID:              func(pid int) (lineageProcessInfo, bool) { p, ok := full[pid]; return p, ok },
			snapshotRegistryWith:    func(f func([]TrackedLineageEntry)) { f(nil) },
			activeOps:               func() map[string]bool { return nil },
			isProtectedResident:     func(int, string, []int) bool { return false },
			liveResidentPIDs:        func() []int { return nil },
			freezeParentsForSIGKILL: true,
			killGroup:               func(int, syscall.Signal) error { t.Fatal("unexpected group signal"); return nil },
			killPID: func(_ int, s syscall.Signal) error {
				signals = append(signals, s)
				return nil
			},
		}
		if err := signalOwnedGroupWith(601, syscall.SIGTERM, 601, "r", false, LineageTags{}, ops); err != nil {
			t.Fatalf("SIGTERM on incomplete snapshot failed: %v", err)
		}
		for _, s := range signals {
			if s == syscall.SIGSTOP {
				t.Fatalf("SIGTERM must not send SIGSTOP, got %v", signals)
			}
		}
	})

	t.Run("SIGKILL_live_root_failure_vs_exited_root", func(t *testing.T) {
		liveOps := groupSignalOps{
			selfPID: 500,
			snapshotStatus: func() (lineageSnapshotResult, error) {
				return lineageSnapshotResult{incomplete: true, processes: []lineageProcessInfo{root}}, nil
			},
			inspectPID:              func(pid int) (lineageProcessInfo, bool) { return root, pid == 601 },
			probe:                   func(int, string) ProcessProbeStatus { return ProbeAlive },
			snapshotRegistryWith:    func(f func([]TrackedLineageEntry)) { f(nil) },
			activeOps:               func() map[string]bool { return nil },
			isProtectedResident:     func(int, string, []int) bool { return false },
			liveResidentPIDs:        func() []int { return nil },
			freezeParentsForSIGKILL: true,
			killGroup:               func(int, syscall.Signal) error { t.Fatal("unexpected group signal"); return nil },
			signalAtomic:            func(int, string, syscall.Signal, func(func() error) (bool, error)) (bool, error) { return false, nil },
		}
		err := signalOwnedGroupWith(601, syscall.SIGKILL, 601, "r", false, LineageTags{}, liveOps)
		if !errors.Is(err, ErrCleanupUnconfirmed) || !errors.Is(err, errSignalDeliveryFailed) {
			t.Fatalf("expected live root SIGKILL failure to return ErrCleanupUnconfirmed + errSignalDeliveryFailed, got %v", err)
		}

		exitedOps := liveOps
		exitedOps.inspectPID = func(int) (lineageProcessInfo, bool) { return lineageProcessInfo{}, false }
		exitedOps.probe = func(int, string) ProcessProbeStatus { return ProbeExited }
		if err := signalOwnedGroupWith(601, syscall.SIGKILL, 601, "r", false, LineageTags{}, exitedOps); err != nil {
			t.Fatalf("expected confirmed exited root to return nil, got %v", err)
		}
	})
}

// TestR12F7_TimedOutRunAndCombinedOutputAreBoundedAndRaceFreeWithLiveOutput
// verifies Codex R12 #2 (F7-A) and #6 (F7-B):
//  1. Single ignoring root with incomplete snapshot and rejected per-PID SIGKILL
//     returns bounded with ErrCleanupUnconfirmed in both plain Command and
//     CommandContext modes.
//  2. Continuous child stdout output during timed-out CombinedOutput and Run
//     with caller-owned bytes.Buffer is 100% race-free under -race, restores
//     cmd.Stdout/cmd.Stderr, and releases ownership once unblocked.
func TestR12F7_TimedOutRunAndCombinedOutputAreBoundedAndRaceFreeWithLiveOutput(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not found")
	}

	for _, mode := range []string{"plain_bound", "context_bound", "combined_output", "run_caller_buffer"} {
		t.Run(mode, func(t *testing.T) {
			dir := t.TempDir()
			ready := filepath.Join(dir, "ready")
			ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
			defer cancel()

			var block atomic.Bool
			block.Store(true)
			groupSignalOpsMu.Lock()
			prev := groupSignalOpsOverride
			groupSignalOpsOverride = func() groupSignalOps {
				ops := defaultGroupSignalOps()
				oldSnap := ops.snapshotStatus
				ops.snapshotStatus = func() (lineageSnapshotResult, error) {
					r, e := oldSnap()
					r.incomplete = true
					return r, e
				}
				orig := ops.signalAtomic
				ops.signalAtomic = func(pid int, token string, sig syscall.Signal, critical func(func() error) (bool, error)) (bool, error) {
					if block.Load() && (sig == syscall.SIGKILL || sig == syscall.SIGSTOP) {
						return false, nil
					}
					return orig(pid, token, sig, critical)
				}
				return ops
			}
			groupSignalOpsMu.Unlock()
			t.Cleanup(func() {
				block.Store(false)
				groupSignalOpsMu.Lock()
				groupSignalOpsOverride = prev
				groupSignalOpsMu.Unlock()
			})

			script := `
import os, signal, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
if sys.argv[2] in ('combined_output', 'run_caller_buffer') and os.fork() == 0:
    time.sleep(5)
    os._exit(0)
open(sys.argv[1], 'w').close()
for _ in range(500):
    os.write(1, b'x' * 64)
    time.sleep(0.01)
`
			cmd := exec.Command(py, "-c", script, ready, mode)
			budget := 100 * time.Millisecond
			if mode == "context_bound" {
				cmd = exec.CommandContext(ctx, py, "-c", script, ready, mode)
				budget = 5 * time.Second
			}

			var callerBuf bytes.Buffer
			if mode == "run_caller_buffer" {
				cmd.Stdout = &callerBuf
				cmd.Stderr = &callerBuf
			}

			done := make(chan error, 1)
			go func() {
				switch mode {
				case "combined_output":
					out, runErr := CombinedOutput(ctx, cmd, budget)
					_ = len(out)
					done <- runErr
				case "run_caller_buffer":
					runErr := Run(ctx, cmd, budget)
					// Immediately read caller-owned bytes.Buffer while child is
					// still writing continuously; must be 100% race-free.
					_ = len(callerBuf.Bytes())
					_ = callerBuf.String()
					done <- runErr
				default:
					done <- Run(ctx, cmd, budget)
				}
			}()

			var rootPID int
			for range 2000 {
				if _, statErr := os.Stat(ready); statErr == nil {
					if v, ok := launches.Load(cmd); ok {
						l := v.(*ownership)
						l.mu.Lock()
						rootPID = l.lineageRootPID
						l.mu.Unlock()
						if rootPID > 1 {
							break
						}
					}
				}
				time.Sleep(time.Millisecond)
			}
			var cleanupOnce sync.Once
			unblock := func() {
				cleanupOnce.Do(func() {
					block.Store(false)
					if rootPID > 1 {
						_ = syscall.Kill(-rootPID, syscall.SIGKILL)
					}
				})
			}
			defer unblock()
			if rootPID <= 1 {
				cancel()
				<-done
				t.Fatal("command never started")
			}

			cancel()
			select {
			case runErr := <-done:
				if !errors.Is(runErr, ErrCleanupUnconfirmed) {
					t.Fatalf("mode=%s: expected ErrCleanupUnconfirmed, got %v", mode, runErr)
				}
				if mode == "run_caller_buffer" && (cmd.Stdout != &callerBuf || cmd.Stderr != &callerBuf) {
					t.Fatalf("mode=%s: expected cmd.Stdout/cmd.Stderr restored to caller buffer", mode)
				}
				// Keep live child writing briefly after Run/CombinedOutput
				// returned so -race would catch any unsynchronized write.
				time.Sleep(40 * time.Millisecond)
				unblock()
			case <-time.After(1800 * time.Millisecond):
				unblock()
				<-done
				t.Fatalf("mode=%s: Run/CombinedOutput did not return bounded", mode)
			}

			for range 500 {
				if _, still := launches.Load(cmd); !still {
					return
				}
				time.Sleep(5 * time.Millisecond)
			}
			t.Fatalf("mode=%s: retained ownership lease never released after unblock", mode)
		})
	}
}

type r13UncomparableWriter struct {
	Buf []byte
	M   map[int]string
	Fn  func()
}

func (r13UncomparableWriter) Write(p []byte) (int, error) { return len(p), nil }

// TestR13P2A_SameWriterHandlesNestedInterfaceWithUncomparableValue verifies
// Codex R13 P2-A: a struct embedding io.Writer is type-comparable even when its
// dynamic interface value is uncomparable (slice/map/func). sameWriter and Run
// must never panic on such values while still sharing one wrapper for equal
// comparable writers.
func TestR13P2A_SameWriterHandlesNestedInterfaceWithUncomparableValue(t *testing.T) {
	sharedBuf := &bytes.Buffer{}
	nestedComparable := struct{ io.Writer }{sharedBuf}
	nestedUncomparable := struct{ io.Writer }{r13UncomparableWriter{}}

	for _, tc := range []struct {
		name string
		w    io.Writer
		same bool
	}{
		{"nil", nil, false},
		{"file", os.Stdout, true},
		{"buffer", sharedBuf, true},
		{"nested_comparable", nestedComparable, true},
		{"direct_uncomparable", r13UncomparableWriter{}, false},
		{"nested_uncomparable", nestedUncomparable, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			defer func() {
				if r := recover(); r != nil {
					t.Fatalf("Run/sameWriter panicked on %s: %v", tc.name, r)
				}
			}()
			if got := sameWriter(tc.w, tc.w); got != tc.same {
				t.Fatalf("sameWriter(%s) = %v, want %v", tc.name, got, tc.same)
			}
			cmd := exec.Command("/bin/sh", "-c", "true")
			cmd.Stdout, cmd.Stderr = tc.w, tc.w
			if err := Run(t.Context(), cmd, 100*time.Millisecond); err != nil {
				t.Fatalf("Run(%s): %v", tc.name, err)
			}
			if !reflect.DeepEqual(cmd.Stdout, tc.w) || !reflect.DeepEqual(cmd.Stderr, tc.w) {
				t.Fatalf("Run(%s) did not restore original writers", tc.name)
			}
		})
	}
}

// TestR13P1B_ExitCodeClassificationViaErrorsAsIsRaceFreeOnTimedOutRun verifies
// Codex R13 P1-B: callers classifying exit codes via errors.As(err, &exitErr)
// (instead of touching cmd.ProcessState directly) correctly map real exit 44
// AND stay completely race-free when Run returns ErrCleanupUnconfirmed with a
// deferred background Wait still running.
func TestR13P1B_ExitCodeClassificationViaErrorsAsIsRaceFreeOnTimedOutRun(t *testing.T) {
	t.Run("real_exit_44", func(t *testing.T) {
		cmd := exec.Command("/bin/sh", "-c", "exit 44")
		err := Run(t.Context(), cmd, 250*time.Millisecond)
		var exitErr *exec.ExitError
		if errors.Is(err, ErrCleanupUnconfirmed) || !errors.As(err, &exitErr) || exitErr.ExitCode() != 44 {
			t.Fatalf("expected clean *exec.ExitError(44), got err=%v", err)
		}
	})

	t.Run("deferred_wait_cleanup_unconfirmed", func(t *testing.T) {
		groupSignalOpsMu.Lock()
		prev := groupSignalOpsOverride
		groupSignalOpsOverride = func() groupSignalOps {
			ops := defaultGroupSignalOps()
			original := ops.snapshotStatus
			ops.snapshotStatus = func() (lineageSnapshotResult, error) {
				s, e := original()
				s.incomplete = true
				return s, e
			}
			ops.signalAtomic = func(int, string, syscall.Signal, func(func() error) (bool, error)) (bool, error) {
				return false, nil
			}
			return ops
		}
		groupSignalOpsMu.Unlock()
		defer func() {
			groupSignalOpsMu.Lock()
			groupSignalOpsOverride = prev
			groupSignalOpsMu.Unlock()
		}()

		ctx, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
		defer cancel()
		cmd := exec.Command("/bin/sleep", "1.4")
		cmd.Stdin = strings.NewReader("")
		var out bytes.Buffer
		cmd.Stdout = &out

		err := Run(ctx, cmd, 250*time.Millisecond)
		var exitErr *exec.ExitError
		if !errors.Is(err, ErrCleanupUnconfirmed) && errors.As(err, &exitErr) && exitErr.ExitCode() == 44 {
			t.Fatal("unexpected exit 44 classification")
		}
		if !errors.Is(err, ErrCleanupUnconfirmed) {
			t.Fatalf("expected ErrCleanupUnconfirmed, got %v", err)
		}
		for range 400 {
			if _, ok := launches.Load(cmd); !ok {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatal("retained ownership lease never released after child expired")
	})
}

// TestR14_RunReturnsBareErrorWhenCleanupConfirmed verifies that when process.Run
// confirms cleanup with zero stop errors and zero observation gaps, it returns
// the bare context cause or bare *exec.ExitError (not wrapped in errors.Join),
// matching callers such as internal/uiruntime that distinguish clean stop
// errors from joined cleanup failures.
func TestR14_RunReturnsBareErrorWhenCleanupConfirmed(t *testing.T) {
	t.Run("canceled_context_returns_exact_cause", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		cmd := exec.Command("/bin/sleep", "5")
		go func() {
			time.Sleep(80 * time.Millisecond)
			cancel()
		}()
		err := Run(ctx, cmd, 250*time.Millisecond)
		if err != context.Cause(ctx) { //nolint:errorlint // Contract check: clean cancellation must return bare cause, not errors.Join.
			t.Fatalf("expected bare context cause %T(%v), got %T(%v)", context.Cause(ctx), context.Cause(ctx), err, err)
		}
	})

	t.Run("nonzero_exit_returns_bare_exit_error", func(t *testing.T) {
		cmd := exec.Command("/bin/sh", "-c", "exit 7")
		err := Run(t.Context(), cmd, 250*time.Millisecond)
		exitErr, ok := err.(*exec.ExitError) //nolint:errorlint // Contract check: clean exit must return bare *exec.ExitError, not errors.Join.
		if !ok || exitErr.ExitCode() != 7 {
			t.Fatalf("expected bare *exec.ExitError(7), got %T(%v)", err, err)
		}
	})
}

// TestR15P2_RunPreservesFailedGracefulSIGTERMError verifies Codex R15 Finding 2
// (P2): when graceful SIGTERM delivery fails (e.g. syscall.EPERM) before
// subsequent SIGKILL succeeds, Run preserves the EPERM error alongside the
// cancellation error just as it does for failed SIGKILL, while clean normal
// cancellation without signal errors still returns bare context.Canceled.
func TestR15P2_RunPreservesFailedGracefulSIGTERMError(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 unavailable")
	}

	for _, tc := range []struct {
		name      string
		failSig   syscall.Signal
		wantEPERM bool
	}{
		{"sigterm_eperm_preserved", syscall.SIGTERM, true},
		{"sigkill_eperm_preserved", syscall.SIGKILL, true},
		{"clean_cancel_returns_bare_canceled", 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var failedOnce atomic.Bool
			if tc.failSig != 0 {
				groupSignalOpsMu.Lock()
				prev := groupSignalOpsOverride
				groupSignalOpsOverride = func() groupSignalOps {
					ops := defaultGroupSignalOps()
					origKill := ops.killGroup
					ops.killGroup = func(pgid int, sig syscall.Signal) error {
						if sig == tc.failSig && failedOnce.CompareAndSwap(false, true) {
							return syscall.EPERM
						}
						return origKill(pgid, sig)
					}
					return ops
				}
				groupSignalOpsMu.Unlock()
				defer func() {
					groupSignalOpsMu.Lock()
					groupSignalOpsOverride = prev
					groupSignalOpsMu.Unlock()
				}()
			}

			ready := filepath.Join(t.TempDir(), "ready")
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			cmd := exec.Command(py, "-c", `
import os, signal, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
open(sys.argv[1], "w").close()
time.sleep(2)
`, ready)
			cmd.Env = []string{"PATH=/usr/bin:/bin"}
			go func() {
				deadline := time.Now().Add(3 * time.Second)
				for time.Now().Before(deadline) {
					if _, statErr := os.Stat(ready); statErr == nil {
						break
					}
					time.Sleep(5 * time.Millisecond)
				}
				cancel()
			}()

			err := Run(ctx, cmd, 250*time.Millisecond)
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("expected context.Canceled, got %v", err)
			}
			if tc.wantEPERM {
				if !failedOnce.Load() {
					t.Fatalf("injected killGroup EPERM for %v never fired", tc.failSig)
				}
				if !errors.Is(err, syscall.EPERM) {
					t.Fatalf("expected joined syscall.EPERM for %v failure, got %v", tc.failSig, err)
				}
			} else if err != context.Canceled { //nolint:errorlint // Contract check: clean cancel must remain bare context.Canceled.
				t.Fatalf("expected bare context.Canceled on clean cancel, got %T(%v)", err, err)
			}
		})
	}
}

// TestR16P2_PerPIDSIGTERMPreservesEPERMAndNormalizesESRCH verifies Codex R16
// P2: when incomplete or shared process groups route graceful SIGTERM through
// per-PID delivery, attempted-send OS errors (such as syscall.EPERM) propagate
// through signalOwnedPID and deliverPerPIDOrderedSignals into Run's returned
// error while continuing delivery to remaining eligible PIDs, whereas benign
// syscall.ESRCH / os.ErrProcessDone and veto/identity-mismatch skips do not
// fabricate OS send errors and preserve bare context.Canceled returns.
func TestR16P2_PerPIDSIGTERMPreservesEPERMAndNormalizesESRCH(t *testing.T) {
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 unavailable")
	}

	// 1. Live incomplete-snapshot Run: plain Command (deterministic SIGTERM
	// before grace->SIGKILL) and CommandContext (where cmd.Cancel races
	// SIGKILL against SIGTERM) with per-PID killPID injecting EPERM vs
	// ESRCH/ErrProcessDone once, followed by real group SIGKILL.
	for _, tc := range []struct {
		name           string
		commandContext bool
		injectErr      error
		wantEPERM      bool
	}{
		{"plain_incomplete_sigterm_eperm", false, syscall.EPERM, true},
		{"context_incomplete_cancel_eperm", true, syscall.EPERM, true},
		{"plain_incomplete_sigterm_esrch_control", false, syscall.ESRCH, false},
		{"plain_incomplete_sigterm_done_control", false, os.ErrProcessDone, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var injected atomic.Bool
			groupSignalOpsMu.Lock()
			prev := groupSignalOpsOverride
			groupSignalOpsOverride = func() groupSignalOps {
				ops := defaultGroupSignalOps()
				origSnap := ops.snapshotStatus
				ops.snapshotStatus = func() (lineageSnapshotResult, error) {
					res, err := origSnap()
					if !injected.Load() {
						res.incomplete = true
					}
					return res, err
				}
				ops.killPID = func(pid int, sig syscall.Signal) error {
					matchSig := sig == syscall.SIGTERM || (tc.commandContext && sig == syscall.SIGKILL)
					if matchSig && injected.CompareAndSwap(false, true) {
						return tc.injectErr
					}
					return syscall.Kill(pid, sig)
				}
				return ops
			}
			groupSignalOpsMu.Unlock()
			defer func() {
				groupSignalOpsMu.Lock()
				groupSignalOpsOverride = prev
				groupSignalOpsMu.Unlock()
			}()

			ready := filepath.Join(t.TempDir(), "ready")
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			script := `
import os, signal, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
open(sys.argv[1], "w").close()
time.sleep(2)
`
			var cmd *exec.Cmd
			if tc.commandContext {
				cmd = exec.CommandContext(ctx, py, "-c", script, ready)
			} else {
				cmd = exec.Command(py, "-c", script, ready)
			}
			cmd.Env = []string{"PATH=/usr/bin:/bin"}
			go func() {
				deadline := time.Now().Add(3 * time.Second)
				for time.Now().Before(deadline) {
					if _, statErr := os.Stat(ready); statErr == nil {
						break
					}
					time.Sleep(5 * time.Millisecond)
				}
				cancel()
			}()

			runErr := Run(ctx, cmd, 250*time.Millisecond)
			if !injected.Load() {
				t.Fatalf("injected per-PID SIGTERM error %v never fired", tc.injectErr)
			}
			if !errors.Is(runErr, context.Canceled) {
				t.Fatalf("expected context.Canceled, got %v", runErr)
			}
			if tc.wantEPERM {
				if !errors.Is(runErr, syscall.EPERM) {
					t.Fatalf("expected joined syscall.EPERM, got %v", runErr)
				}
			} else if runErr != context.Canceled { //nolint:errorlint // Contract check: benign ESRCH/ErrProcessDone must preserve bare context.Canceled.
				t.Fatalf("expected bare context.Canceled on %v control, got %T(%v)", tc.injectErr, runErr, runErr)
			}
		})
	}

	// 2. Enumeration-error fallback (signalUnverifiedGroupPerPID) preserves
	// per-PID SIGTERM EPERM and normalizes ESRCH.
	t.Run("enum_error_fallback_sigterm_eperm_and_esrch", func(t *testing.T) {
		root := lineageProcessInfo{PID: 801, PPID: 1, PGID: 801, StartToken: "r801", Env: map[string]string{}}
		for _, tc := range []struct {
			name      string
			killErr   error
			wantEPERM bool
		}{
			{"eperm", syscall.EPERM, true},
			{"esrch", syscall.ESRCH, false},
		} {
			t.Run(tc.name, func(t *testing.T) {
				ops := groupSignalOps{
					selfPID: 500,
					snapshotStatus: func() (lineageSnapshotResult, error) {
						return lineageSnapshotResult{incomplete: true}, errors.New("enum failed")
					},
					inspectPID:              func(pid int) (lineageProcessInfo, bool) { return root, pid == root.PID },
					probe:                   func(int, string) ProcessProbeStatus { return ProbeAlive },
					snapshotRegistryWith:    func(f func([]TrackedLineageEntry)) { f(nil) },
					activeOps:               func() map[string]bool { return nil },
					isProtectedResident:     func(int, string, []int) bool { return false },
					liveResidentPIDs:        func() []int { return nil },
					freezeParentsForSIGKILL: true,
					killGroup:               func(int, syscall.Signal) error { t.Fatal("unexpected group kill"); return nil },
					killPID:                 func(int, syscall.Signal) error { return tc.killErr },
				}
				sigErr := signalOwnedGroupWith(801, syscall.SIGTERM, 801, "r801", false, LineageTags{}, ops)
				if tc.wantEPERM {
					if !errors.Is(sigErr, syscall.EPERM) {
						t.Fatalf("expected syscall.EPERM from fallback per-PID SIGTERM, got %v", sigErr)
					}
				} else if sigErr != nil {
					t.Fatalf("expected nil on fallback per-PID SIGTERM ESRCH, got %v", sigErr)
				}
			})
		}
	})

	// 3. Veto / identity mismatch skips inside signalOwnedPID must NOT
	// fabricate OS send errors or invoke killPID on the skipped process.
	t.Run("veto_and_identity_mismatch_skip_without_os_error", func(t *testing.T) {
		root := lineageProcessInfo{PID: 811, PPID: 1, PGID: 811, StartToken: "r811", Env: map[string]string{}}
		child := lineageProcessInfo{PID: 812, PPID: 811, PGID: 811, StartToken: "c812", Env: map[string]string{}}
		for _, mode := range []string{"vetoed_resident_child", "identity_mismatch"} {
			t.Run(mode, func(t *testing.T) {
				var childKillCalls int
				var snapshotDone atomic.Bool
				ops := groupSignalOps{
					selfPID: 500,
					snapshotStatus: func() (lineageSnapshotResult, error) {
						snapshotDone.Store(true)
						return lineageSnapshotResult{incomplete: true, processes: []lineageProcessInfo{root, child}}, nil
					},
					inspectPID: func(pid int) (lineageProcessInfo, bool) {
						if pid == root.PID {
							if mode == "identity_mismatch" {
								replaced := root
								replaced.StartToken = "r811-new"
								return replaced, true
							}
							return root, true
						}
						if pid == child.PID {
							return child, true
						}
						return lineageProcessInfo{}, false
					},
					probe:                func(int, string) ProcessProbeStatus { return ProbeAlive },
					snapshotRegistryWith: func(f func([]TrackedLineageEntry)) { f(nil) },
					activeOps:            func() map[string]bool { return nil },
					isProtectedResident: func(pid int, _ string, _ []int) bool {
						// Flip child into a protected resident only during atomic
						// revalidation inside signalOwnedPID.
						return mode == "vetoed_resident_child" && snapshotDone.Load() && pid == child.PID
					},
					liveResidentPIDs:        func() []int { return nil },
					freezeParentsForSIGKILL: true,
					killGroup:               func(int, syscall.Signal) error { t.Fatal("unexpected group kill"); return nil },
					killPID: func(pid int, _ syscall.Signal) error {
						if pid == child.PID {
							childKillCalls++
							return syscall.EPERM
						}
						return nil
					},
				}
				sigErr := signalOwnedGroupWith(811, syscall.SIGTERM, 811, "r811", false, LineageTags{}, ops)
				if sigErr != nil {
					t.Fatalf("mode=%s: expected nil error on skip/veto, got %v", mode, sigErr)
				}
				if childKillCalls != 0 {
					t.Fatalf("mode=%s: expected 0 killPID calls on vetoed/mismatched child, got %d", mode, childKillCalls)
				}
			})
		}
	})

	// 4. Multi-PID per-PID SIGTERM: EPERM on the first PID must join EPERM and
	// still deliver SIGTERM to the remaining eligible PIDs.
	t.Run("multi_pid_eperm_continues_delivery_to_remaining_pids", func(t *testing.T) {
		root := lineageProcessInfo{PID: 821, PPID: 1, PGID: 821, StartToken: "r821", Env: map[string]string{}}
		child := lineageProcessInfo{PID: 822, PPID: 821, PGID: 821, StartToken: "c822", Env: map[string]string{}}
		var attempted []int
		ops := groupSignalOps{
			selfPID: 500,
			snapshotStatus: func() (lineageSnapshotResult, error) {
				return lineageSnapshotResult{incomplete: true, processes: []lineageProcessInfo{root, child}}, nil
			},
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				switch pid {
				case root.PID:
					return root, true
				case child.PID:
					return child, true
				default:
					return lineageProcessInfo{}, false
				}
			},
			probe:                   func(int, string) ProcessProbeStatus { return ProbeAlive },
			snapshotRegistryWith:    func(f func([]TrackedLineageEntry)) { f(nil) },
			activeOps:               func() map[string]bool { return nil },
			isProtectedResident:     func(int, string, []int) bool { return false },
			liveResidentPIDs:        func() []int { return nil },
			freezeParentsForSIGKILL: true,
			killGroup:               func(int, syscall.Signal) error { t.Fatal("unexpected group kill"); return nil },
			killPID: func(pid int, sig syscall.Signal) error {
				if sig != syscall.SIGTERM {
					t.Fatalf("unexpected signal %v", sig)
				}
				attempted = append(attempted, pid)
				if pid == child.PID {
					return syscall.EPERM
				}
				return nil
			},
		}
		sigErr := signalOwnedGroupWith(821, syscall.SIGTERM, 821, "r821", false, LineageTags{}, ops)
		if !errors.Is(sigErr, syscall.EPERM) {
			t.Fatalf("expected joined syscall.EPERM, got %v", sigErr)
		}
		if !slices.Equal(attempted, []int{child.PID, root.PID}) {
			t.Fatalf("expected delivery to continue from child to root, attempted=%v", attempted)
		}
	})
}
