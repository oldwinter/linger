//go:build darwin || linux

package resourcemanager

import (
	"context"
	"strconv"
	"sync"
	"testing"
	"time"

	rmproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// TestRound11LiveForeignDaemonPIDWithoutManagedVetoesRegMatched verifies Codex
// Round-11 P1-2: child 610 has a stale local ended-opA registry entry and
// unreadable env on initial scan; live inspection parses partial env
// LINGERX_DAEMON_PID=900 + EnvReadFailed=true (WITHOUT LINGERX_MANAGED=1);
// external daemon 900 is absent from the initial scan snapshot but live via
// IsPIDAlive(900)==true. BOTH terminate_tree and reap_orphans MUST hard-veto
// 610 BEFORE regMatched can authorize signaling.
func TestRound11LiveForeignDaemonPIDWithoutManagedVetoesRegMatched(t *testing.T) {
	t.Parallel()
	const (
		daemonPID  = 500
		foreignPID = 900
		rootPID    = 601
		childPID   = 610
		instID     = "daemon-500-rm-r11-p1-2"
		opA        = "op-A-ended"
		rootTok    = "1701400001.000001"
		childTok   = "1701400010.000010"
	)

	now := time.Unix(1_701_400_300, 0).UTC()
	rootStartNS := now.Add(-60 * time.Second).UnixNano()
	childStartNS := now.Add(-55 * time.Second).UnixNano()

	rawDaemon := rawOSProcess{
		PID: daemonPID, PPID: 1, PGID: daemonPID,
		StartTimeNS: now.Add(-time.Hour).UnixNano(), StartToken: "1701400000.000000",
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
	scanChildUnreadable := rawOSProcess{
		PID: childPID, PPID: rootPID, PGID: rootPID,
		StartTimeNS: childStartNS, StartToken: childTok,
		Name: "worker", MemoryBytes: 32 << 20,
		EnvReadFailed: true,
	}
	// Live inspect parses LINGERX_DAEMON_PID=900 then encounters BROKEN
	// (EnvReadFailed=true, NO LINGERX_MANAGED=1).
	liveChildForeignPartial := rawOSProcess{
		PID: childPID, PPID: rootPID, PGID: rootPID,
		StartTimeNS: childStartNS, StartToken: childTok,
		Name: "worker", MemoryBytes: 32 << 20,
		Env:           map[string]string{rmproc.EnvDaemonPID: strconv.Itoa(foreignPID)},
		EnvReadFailed: true,
	}
	staleTracked := []rmproc.TrackedLineageEntry{{
		PID:            childPID,
		StartToken:     childTok,
		OperationID:    opA,
		DaemonInstance: instID,
		DaemonPID:      daemonPID,
	}}

	makeService := func(t *testing.T, scanChild, inspectChild rawOSProcess, isAlive func(int) bool, signaled map[int]int, mu *sync.Mutex) *Service {
		t.Helper()
		return NewService(Dependencies{
			StateDirectory:       t.TempDir(),
			DaemonPID:            daemonPID,
			DaemonInstanceID:     instID,
			Now:                  func() time.Time { return now },
			IsRecentlyFinishedOp: func(string, time.Time, time.Duration) bool { return false },
			IsPIDAlive:           isAlive,
			ScanHostProcesses: func() ([]rawOSProcess, error) {
				// Foreign daemon 900 is deliberately NOT present in scan snapshot.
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
				mu.Lock()
				defer mu.Unlock()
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
			TrackedLineageEntries: func() []rmproc.TrackedLineageEntry { return staleTracked },
			SnapshotTrackedLineageWith: func(fn func([]rmproc.TrackedLineageEntry)) {
				fn(staleTracked)
			},
			SignalVerifiedProcessAtomic: func(pid int, startNS int64, _ bool, runCritical func(send func() error) error) error {
				if (pid == rootPID && startNS != rootStartNS) || (pid == childPID && startNS != childStartNS) {
					return ErrIdentityMismatch
				}
				return runCritical(func() error {
					mu.Lock()
					signaled[pid]++
					mu.Unlock()
					return nil
				})
			},
		})
	}

	for _, tc := range []struct {
		name string
		req  ActionRequest
	}{
		{
			name: "terminate_tree_on_child",
			req:  ActionRequest{Action: ActionTerminateTree, PID: childPID, StartTimeNS: childStartNS},
		},
		{
			name: "terminate_tree_on_root",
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
			aliveChecked := false
			svc := makeService(t, scanChildUnreadable, liveChildForeignPartial, func(pid int) bool {
				if pid == foreignPID {
					aliveChecked = true
					return true
				}
				return pid == daemonPID
			}, signaled, &mu)

			res, err := svc.ExecuteAction(context.Background(), tc.req)
			if err != nil {
				t.Fatalf("ExecuteAction(%s) unexpected error: %v", tc.name, err)
			}
			if signaled[childPID] != 0 {
				t.Fatalf("%s signaled child %d despite live foreign LINGERX_DAEMON_PID=%d (no MANAGED, EnvReadFailed=true): res=%+v", tc.name, childPID, foreignPID, res)
			}
			if !aliveChecked {
				t.Fatalf("%s never queried live IsPIDAlive(%d) before regMatched", tc.name, foreignPID)
			}
		})
	}

	t.Run("nil_IsPIDAlive_fails_closed_for_live_foreign_daemon_pid", func(t *testing.T) {
		svc := &Service{
			deps: Dependencies{
				DaemonPID:        daemonPID,
				DaemonInstanceID: instID,
				Now:              func() time.Time { return now },
				IsPIDAlive:       nil,
			},
		}
		if !svc.hasProtectedForeignOrInvalidDaemonEnv(liveChildForeignPartial, nil) {
			t.Fatal("expected nil IsPIDAlive probe to fail closed on foreign LINGERX_DAEMON_PID=900")
		}
	})
}

// TestRound11WhitespaceKeySpoofAndDuplicateTagConflictVetoResourceManager
// verifies Codex Round-11 P1-3 end-to-end in Resource Manager:
//  1. "LINGERX_OP_ID=B\x00BROKEN\x00 LINGERX_OP_ID=A\x00" keeps OpID="B" and
//     vetoes both terminate_tree and reap_orphans even with stale registry A
//     and active op B.
//  2. Duplicate conflicting "LINGERX_OP_ID=B\x00LINGERX_OP_ID=A\x00" and
//     "LINGERX_OP_ID=A\x00LINGERX_OP_ID=B\x00" set EnvTagConflict=true and
//     unconditionally hard-veto both terminate_tree and reap_orphans even with
//     stale registry A and empty activeOps.
func TestRound11WhitespaceKeySpoofAndDuplicateTagConflictVetoResourceManager(t *testing.T) {
	t.Parallel()
	const (
		daemonPID = 500
		rootPID   = 601
		childPID  = 610
		instID    = "daemon-500-rm-r11-p1-3"
		opA       = "A"
		opB       = "B"
		rootTok   = "1701500001.000001"
		childTok  = "1701500010.000010"
	)

	now := time.Unix(1_701_500_300, 0).UTC()
	rootStartNS := now.Add(-60 * time.Second).UnixNano()
	childStartNS := now.Add(-55 * time.Second).UnixNano()

	parseEntries := func(entries ...string) (map[string]string, bool, bool) {
		var env map[string]string
		envOK := true
		conflict := false
		for _, e := range entries {
			rmproc.RecordPOSIXTrackedEnvEntry(e, &env, &envOK, &conflict)
		}
		return env, envOK, conflict
	}

	rawDaemon := rawOSProcess{
		PID: daemonPID, PPID: 1, PGID: daemonPID,
		StartTimeNS: now.Add(-time.Hour).UnixNano(), StartToken: "1701500000.000000",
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
	scanChildUnreadable := rawOSProcess{
		PID: childPID, PPID: rootPID, PGID: rootPID,
		StartTimeNS: childStartNS, StartToken: childTok,
		Name: "worker", MemoryBytes: 16 << 20,
		EnvReadFailed: true,
	}
	staleTrackedA := []rmproc.TrackedLineageEntry{{
		PID:            childPID,
		StartToken:     childTok,
		OperationID:    opA,
		DaemonInstance: instID,
		DaemonPID:      daemonPID,
	}}

	for _, tc := range []struct {
		name         string
		rawEntries   []string
		wantOpID     string
		wantConflict bool
		activeOps    []ActiveOperation
	}{
		{
			name:         "leading_space_spoof_preserves_opB_with_active_B",
			rawEntries:   []string{"LINGERX_OP_ID=B", "BROKEN", " LINGERX_OP_ID=A"},
			wantOpID:     opB,
			wantConflict: false,
			activeOps:    []ActiveOperation{{OperationID: opB}},
		},
		{
			name:         "duplicate_conflict_B_then_A_hard_veto",
			rawEntries:   []string{"LINGERX_OP_ID=B", "LINGERX_OP_ID=A"},
			wantOpID:     opB,
			wantConflict: true,
		},
		{
			name:         "duplicate_conflict_A_then_B_hard_veto_overrides_regMatched",
			rawEntries:   []string{"LINGERX_OP_ID=A", "LINGERX_OP_ID=B"},
			wantOpID:     opA,
			wantConflict: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env, envOK, conflict := parseEntries(tc.rawEntries...)
			if envOK {
				t.Fatalf("expected envOK=false for %v", tc.rawEntries)
			}
			if conflict != tc.wantConflict {
				t.Fatalf("conflict = %v, want %v", conflict, tc.wantConflict)
			}
			if env[rmproc.EnvOperationID] != tc.wantOpID {
				t.Fatalf("env[LINGERX_OP_ID] = %q, want %q", env[rmproc.EnvOperationID], tc.wantOpID)
			}

			liveChild := rawOSProcess{
				PID: childPID, PPID: rootPID, PGID: rootPID,
				StartTimeNS: childStartNS, StartToken: childTok,
				Name: "worker", MemoryBytes: 16 << 20,
				Env:            env,
				EnvReadFailed:  !envOK,
				EnvTagConflict: conflict,
			}

			for _, actionTC := range []struct {
				name string
				req  ActionRequest
			}{
				{name: "terminate_tree_child", req: ActionRequest{Action: ActionTerminateTree, PID: childPID, StartTimeNS: childStartNS}},
				{name: "terminate_tree_root", req: ActionRequest{Action: ActionTerminateTree, PID: rootPID, StartTimeNS: rootStartNS}},
				{name: "reap_orphans", req: ActionRequest{Action: ActionReapOrphans}},
			} {
				t.Run(actionTC.name, func(t *testing.T) {
					var mu sync.Mutex
					signaled := make(map[int]int)
					svc := NewService(Dependencies{
						StateDirectory:       t.TempDir(),
						DaemonPID:            daemonPID,
						DaemonInstanceID:     instID,
						Now:                  func() time.Time { return now },
						IsRecentlyFinishedOp: func(string, time.Time, time.Duration) bool { return false },
						ActiveOperations:     func() []ActiveOperation { return tc.activeOps },
						ScanHostProcesses: func() ([]rawOSProcess, error) {
							return []rawOSProcess{rawDaemon, rawRootA, scanChildUnreadable}, nil
						},
						InspectLiveProcess: func(pid int) (rawOSProcess, bool) {
							switch pid {
							case daemonPID:
								return rawDaemon, true
							case rootPID:
								return rawRootA, true
							case childPID:
								return liveChild, true
							default:
								return rawOSProcess{}, false
							}
						},
						ProbeProcessIdentity: func(pid int, startNS int64) rmproc.ProcessProbeStatus {
							mu.Lock()
							defer mu.Unlock()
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
						TrackedLineageEntries: func() []rmproc.TrackedLineageEntry { return staleTrackedA },
						SnapshotTrackedLineageWith: func(fn func([]rmproc.TrackedLineageEntry)) {
							fn(staleTrackedA)
						},
						SignalVerifiedProcessAtomic: func(pid int, startNS int64, _ bool, runCritical func(send func() error) error) error {
							if (pid == rootPID && startNS != rootStartNS) || (pid == childPID && startNS != childStartNS) {
								return ErrIdentityMismatch
							}
							return runCritical(func() error {
								mu.Lock()
								signaled[pid]++
								mu.Unlock()
								return nil
							})
						},
					})

					res, err := svc.ExecuteAction(context.Background(), actionTC.req)
					if err != nil {
						t.Fatalf("ExecuteAction(%s) error: %v", actionTC.name, err)
					}
					if signaled[childPID] != 0 {
						t.Fatalf("%s/%s signaled protected child %d (%d times): res=%+v", tc.name, actionTC.name, childPID, signaled[childPID], res)
					}
				})
			}
		})
	}
}
