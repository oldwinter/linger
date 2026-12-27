//go:build darwin || linux

package resourcemanager

import (
	"context"
	"errors"
	"strconv"
	"sync"
	"testing"
	"time"

	rmproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// TestRound10ResourceManagerRefusesUnknownEnvTargetsInTerminateTreeAndReapOrphans
// verifies Codex Round-10 P1-2 (path 3): when ended operation A has passed the
// settlement grace period and its live root 601 has an unregistered child 610
// (PPID=PGID=601) whose environment read fails (EnvReadFailed=true) in both
// snapshot and live inspection, NEITHER terminate_tree NOR reap_orphans may
// signal 610.
func TestRound10ResourceManagerRefusesUnknownEnvTargetsInTerminateTreeAndReapOrphans(t *testing.T) {
	t.Parallel()
	const (
		daemonPID = 500
		rootPID   = 601
		childPID  = 610
		instID    = "daemon-500-rm-r10-envfail"
		opA       = "op-A-ended-past-grace"
		opB       = "op-B-foreign"
		rootTok   = "1700400001.000001"
		childTok  = "1700400002.000002"
	)

	now := time.Unix(1_700_400_300, 0).UTC()
	rootStartNS := now.Add(-60 * time.Second).UnixNano()
	childStartNS := now.Add(-55 * time.Second).UnixNano()

	rawDaemon := rawOSProcess{
		PID: daemonPID, PPID: 1, PGID: daemonPID,
		StartTimeNS: now.Add(-time.Hour).UnixNano(), StartToken: "1700400000.000000",
		Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon",
	}
	rawRootA := rawOSProcess{
		PID: rootPID, PPID: daemonPID, PGID: rootPID,
		StartTimeNS: rootStartNS, StartToken: rootTok,
		Name: "node", MemoryBytes: 64 << 20,
		Env: map[string]string{
			rmproc.EnvManaged:        "1",
			rmproc.EnvDaemonInstance: instID,
			rmproc.EnvDaemonPID:      strconv.Itoa(daemonPID),
			rmproc.EnvOperationID:    opA,
		},
	}

	makeService := func(
		t *testing.T,
		scanChild rawOSProcess,
		inspectChild rawOSProcess,
		tracked []rmproc.TrackedLineageEntry,
		signaled map[int]int,
		signaledMu *sync.Mutex,
	) *Service {
		t.Helper()
		return NewService(Dependencies{
			StateDirectory:   t.TempDir(),
			DaemonPID:        daemonPID,
			DaemonInstanceID: instID,
			Now:              func() time.Time { return now },
			IsRecentlyFinishedOp: func(string, time.Time, time.Duration) bool {
				// Operation A has passed the orphan settlement grace period.
				return false
			},
			ScanHostProcesses: func() ([]rawOSProcess, error) {
				return []rawOSProcess{rawDaemon, rawRootA, scanChild}, nil
			},
			InspectLiveProcess: func(pid int) (rawOSProcess, bool) {
				switch pid {
				case daemonPID:
					return rawDaemon, true
				case rootPID:
					return rawRootA, true
				case childPID:
					return inspectChild, true
				default:
					return rawOSProcess{}, false
				}
			},
			ProbeProcessIdentity: func(pid int, startNS int64) rmproc.ProcessProbeStatus {
				signaledMu.Lock()
				defer signaledMu.Unlock()
				if pid == rootPID && startNS == rootStartNS {
					if signaled[rootPID] > 0 {
						return rmproc.ProbeExited
					}
					return rmproc.ProbeAlive
				}
				if pid == childPID && startNS == childStartNS {
					if signaled[childPID] > 0 {
						return rmproc.ProbeExited
					}
					return rmproc.ProbeAlive
				}
				return rmproc.ProbeExited
			},
			TrackedLineageEntries: func() []rmproc.TrackedLineageEntry { return tracked },
			SnapshotTrackedLineageWith: func(fn func([]rmproc.TrackedLineageEntry)) {
				fn(tracked)
			},
			SignalVerifiedProcessAtomic: func(pid int, startNS int64, _ bool, runCritical func(send func() error) error) error {
				if (pid == rootPID && startNS != rootStartNS) || (pid == childPID && startNS != childStartNS) {
					return ErrIdentityMismatch
				}
				return runCritical(func() error {
					signaledMu.Lock()
					signaled[pid]++
					signaledMu.Unlock()
					return nil
				})
			},
		})
	}

	unreadableChild := rawOSProcess{
		PID: childPID, PPID: rootPID, PGID: rootPID,
		StartTimeNS: childStartNS, StartToken: childTok,
		Name: "sleep", MemoryBytes: 16 << 20,
		EnvReadFailed: true,
	}
	corruptOpBChild := rawOSProcess{
		PID: childPID, PPID: rootPID, PGID: rootPID,
		StartTimeNS: childStartNS, StartToken: childTok,
		Name: "worker", MemoryBytes: 16 << 20,
		Env:           map[string]string{rmproc.EnvOperationID: opB},
		EnvReadFailed: true,
	}
	readableUntaggedChild := rawOSProcess{
		PID: childPID, PPID: rootPID, PGID: rootPID,
		StartTimeNS: childStartNS, StartToken: childTok,
		Name: "sleep", MemoryBytes: 16 << 20,
	}

	t.Run("twice_unreadable_child_blocked_in_terminate_tree_and_reap_orphans", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			req  ActionRequest
		}{
			{
				name: "terminate_tree_root",
				req:  ActionRequest{Action: ActionTerminateTree, PID: rootPID, StartTimeNS: rootStartNS},
			},
			{
				name: "reap_orphans",
				req:  ActionRequest{Action: ActionReapOrphans},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				var mu sync.Mutex
				signaled := make(map[int]int)
				svc := makeService(t, unreadableChild, unreadableChild, nil, signaled, &mu)

				res, err := svc.ExecuteAction(context.Background(), tc.req)
				if err != nil {
					t.Fatalf("ExecuteAction(%s): %v", tc.name, err)
				}
				if signaled[childPID] != 0 {
					t.Fatalf("%s signaled twice-unreadable child %d (%d times), res=%+v", tc.name, childPID, signaled[childPID], res)
				}
				if signaled[rootPID] == 0 {
					t.Fatalf("%s expected past-grace orphan root %d to be signaled, res=%+v", tc.name, rootPID, res)
				}
			})
		}

		t.Run("terminate_tree_direct_on_unreadable_child_forbidden", func(t *testing.T) {
			var mu sync.Mutex
			signaled := make(map[int]int)
			svc := makeService(t, unreadableChild, unreadableChild, nil, signaled, &mu)

			_, err := svc.ExecuteAction(context.Background(), ActionRequest{
				Action:      ActionTerminateTree,
				PID:         childPID,
				StartTimeNS: childStartNS,
			})
			if !errors.Is(err, ErrForbiddenTarget) {
				t.Fatalf("terminate_tree(610) error = %v, want ErrForbiddenTarget", err)
			}
			if signaled[childPID] != 0 {
				t.Fatalf("terminate_tree(610) signaled unreadable child %d", childPID)
			}
		})
	})

	t.Run("live_inspect_env_read_failed_after_readable_scan_blocks_ancestor_fallback", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			req  ActionRequest
		}{
			{
				name: "terminate_tree_root",
				req:  ActionRequest{Action: ActionTerminateTree, PID: rootPID, StartTimeNS: rootStartNS},
			},
			{
				name: "reap_orphans",
				req:  ActionRequest{Action: ActionReapOrphans},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				var mu sync.Mutex
				signaled := make(map[int]int)
				// Scan 1 sees readable untagged child 610 (attributed as OwnershipDaemonDescendant),
				// then live inspect returns EnvReadFailed=true. actions_verify.go MUST refuse
				// to fall back to ancestor 601.
				svc := makeService(t, readableUntaggedChild, unreadableChild, nil, signaled, &mu)

				res, err := svc.ExecuteAction(context.Background(), tc.req)
				if err != nil {
					t.Fatalf("ExecuteAction(%s): %v", tc.name, err)
				}
				if signaled[childPID] != 0 {
					t.Fatalf("%s signaled child %d despite live inspect EnvReadFailed=true (res=%+v)", tc.name, childPID, res)
				}
				if signaled[rootPID] == 0 {
					t.Fatalf("%s expected orphan root %d to be signaled, res=%+v", tc.name, rootPID, res)
				}
			})
		}
	})

	t.Run("corrupted_env_preserving_opB_vetoed_even_with_stale_opA_registry", func(t *testing.T) {
		staleTracked := []rmproc.TrackedLineageEntry{{
			PID:            childPID,
			StartToken:     childTok,
			OperationID:    opA,
			DaemonInstance: instID,
			DaemonPID:      daemonPID,
		}}
		for _, tc := range []struct {
			name string
			req  ActionRequest
		}{
			{
				name: "terminate_tree_root",
				req:  ActionRequest{Action: ActionTerminateTree, PID: rootPID, StartTimeNS: rootStartNS},
			},
			{
				name: "reap_orphans",
				req:  ActionRequest{Action: ActionReapOrphans},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				var mu sync.Mutex
				signaled := make(map[int]int)
				svc := makeService(t, corruptOpBChild, corruptOpBChild, staleTracked, signaled, &mu)

				res, err := svc.ExecuteAction(context.Background(), tc.req)
				if err != nil {
					t.Fatalf("ExecuteAction(%s): %v", tc.name, err)
				}
				if signaled[childPID] != 0 {
					t.Fatalf("%s signaled child %d carrying preserved LINGERX_OP_ID=%s (res=%+v)", tc.name, childPID, opB, res)
				}
			})
		}
	})

	t.Run("direct_opA_registry_proof_with_EnvReadFailed_still_reaped", func(t *testing.T) {
		tracked := []rmproc.TrackedLineageEntry{{
			PID:            childPID,
			StartToken:     childTok,
			OperationID:    opA,
			DaemonInstance: instID,
			DaemonPID:      daemonPID,
		}}
		var mu sync.Mutex
		signaled := make(map[int]int)
		svc := makeService(t, unreadableChild, unreadableChild, tracked, signaled, &mu)

		res, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionReapOrphans})
		if err != nil {
			t.Fatalf("ExecuteAction(ActionReapOrphans): %v", err)
		}
		if signaled[childPID] == 0 {
			t.Fatalf("expected directly registered opA child %d (SIP/EnvReadFailed) to be reaped, got res=%+v", childPID, res)
		}
	})
}
