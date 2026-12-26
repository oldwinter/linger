//go:build darwin || linux

package resourcemanager

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	rmproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// TestResourceManagerAtomicCheckAndSignalNoUnlockWindow reproduces Codex Round-9
// P1-1 on the resourcemanager/actions.go signaling paths: final lineage registry
// + activeOps + resident verification and non-blocking signal delivery run under
// the SAME lineageRegistry.mu hold so concurrent op-B activation + re-registration
// of an untagged orphan (610, tokenB) cannot slip between check and signal.
func TestResourceManagerAtomicCheckAndSignalNoUnlockWindow(t *testing.T) {
	t.Parallel()
	const (
		daemonPID = 500
		instID    = "daemon-500-rm-r9-atomic"
		opA       = "op-A-ended"
		opB       = "op-B-active"
		targetPID = 610
		tokenB    = "1700090210.222222"
	)

	now := time.Unix(1_700_090_300, 0).UTC()
	targetStartNS := now.Add(-30 * time.Second).UnixNano()
	rawDaemon := rawOSProcess{
		PID: daemonPID, PPID: 1, PGID: daemonPID,
		StartTimeNS: now.Add(-time.Hour).UnixNano(), StartToken: "1.0",
		Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon",
	}
	rawTarget := rawOSProcess{
		PID: targetPID, PPID: 1, PGID: 601,
		StartTimeNS: targetStartNS, StartToken: tokenB,
		Name: "sleep", MemoryBytes: 64 << 20,
	}

	for _, tc := range []struct {
		name      string
		useAtomic bool
	}{
		{name: "SignalVerifiedProcessAtomic_holds_registry_mu_during_send", useAtomic: true},
		{name: "SignalProcess_fallback_holds_registry_mu_during_send", useAtomic: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var regMu sync.Mutex
			tracked := []rmproc.TrackedLineageEntry{{
				PID: targetPID, StartToken: tokenB, OperationID: opA,
				DaemonInstance: instID, DaemonPID: daemonPID,
			}}
			var activeMu sync.Mutex
			activeOps := []ActiveOperation{}

			snapshotWith := func(fn func(entries []rmproc.TrackedLineageEntry)) {
				regMu.Lock()
				defer regMu.Unlock()
				out := make([]rmproc.TrackedLineageEntry, len(tracked))
				copy(out, tracked)
				fn(out)
			}
			recordOpB := func() {
				regMu.Lock()
				defer regMu.Unlock()
				tracked = []rmproc.TrackedLineageEntry{{
					PID: targetPID, StartToken: tokenB, OperationID: opB,
					DaemonInstance: instID, DaemonPID: daemonPID,
				}}
			}

			var racedDuringSend atomic.Bool
			var sendCount atomic.Int32
			writeDone := make(chan struct{})
			triggerConcurrentOpB := func() error {
				if sendCount.Add(1) == 1 {
					activeMu.Lock()
					activeOps = []ActiveOperation{{OperationID: opB, AgentID: "agent-b", RuntimeType: "pi"}}
					activeMu.Unlock()
					started := make(chan struct{})
					go func() {
						close(started)
						recordOpB()
						close(writeDone)
					}()
					<-started
					select {
					case <-writeDone:
						racedDuringSend.Store(true)
					case <-time.After(20 * time.Millisecond):
					}
				}
				return nil
			}

			deps := Dependencies{
				StateDirectory:   t.TempDir(),
				DaemonPID:        daemonPID,
				DaemonInstanceID: instID,
				Now:              func() time.Time { return now },
				ScanHostProcesses: func() ([]rawOSProcess, error) {
					return []rawOSProcess{rawDaemon, rawTarget}, nil
				},
				InspectLiveProcess: func(pid int) (rawOSProcess, bool) {
					if pid == targetPID {
						return rawTarget, true
					}
					if pid == daemonPID {
						return rawDaemon, true
					}
					return rawOSProcess{}, false
				},
				ProbeProcessIdentity: func(pid int, startTimeNS int64) rmproc.ProcessProbeStatus {
					if pid == targetPID && startTimeNS == targetStartNS && sendCount.Load() == 0 {
						return rmproc.ProbeAlive
					}
					return rmproc.ProbeExited
				},
				SnapshotTrackedLineageWith: snapshotWith,
				ActiveOperations: func() []ActiveOperation {
					activeMu.Lock()
					defer activeMu.Unlock()
					out := make([]ActiveOperation, len(activeOps))
					copy(out, activeOps)
					return out
				},
			}
			if tc.useAtomic {
				deps.SignalVerifiedProcessAtomic = func(pid int, startNS int64, _ bool, runCritical func(send func() error) error) error {
					if pid != targetPID || startNS != targetStartNS {
						return ErrIdentityMismatch
					}
					return runCritical(triggerConcurrentOpB)
				}
			} else {
				deps.SignalProcess = func(pid int, _ bool) error {
					if pid != targetPID {
						return nil
					}
					return triggerConcurrentOpB()
				}
			}

			svc := NewService(deps)
			if _, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionReapOrphans}); err != nil {
				t.Fatalf("ExecuteAction(ActionReapOrphans): %v", err)
			}
			<-writeDone

			if sendCount.Load() != 1 {
				t.Fatalf("expected 1 send call, got %d", sendCount.Load())
			}
			if racedDuringSend.Load() {
				t.Fatal("op-B recordOpB completed during Resource Manager signal send: registry lock was NOT held across check+send")
			}
		})
	}

	for _, actionReq := range []ActionRequest{
		{Action: ActionReapOrphans},
		{Action: ActionTerminateTree, PID: targetPID, StartTimeNS: targetStartNS},
	} {
		t.Run("opB_claim_before_atomic_send_vetoes_"+actionReq.Action, func(t *testing.T) {
			var regMu sync.Mutex
			tracked := []rmproc.TrackedLineageEntry{{
				PID: targetPID, StartToken: tokenB, OperationID: opA,
				DaemonInstance: instID, DaemonPID: daemonPID,
			}}
			var activeMu sync.Mutex
			activeOps := []ActiveOperation{}

			snapshotWith := func(fn func(entries []rmproc.TrackedLineageEntry)) {
				regMu.Lock()
				defer regMu.Unlock()
				out := make([]rmproc.TrackedLineageEntry, len(tracked))
				copy(out, tracked)
				fn(out)
			}
			recordOpB := func() {
				regMu.Lock()
				defer regMu.Unlock()
				tracked = []rmproc.TrackedLineageEntry{{
					PID: targetPID, StartToken: tokenB, OperationID: opB,
					DaemonInstance: instID, DaemonPID: daemonPID,
				}}
			}

			var claimOnce sync.Once
			var sentCount atomic.Int32
			svc := NewService(Dependencies{
				StateDirectory:   t.TempDir(),
				DaemonPID:        daemonPID,
				DaemonInstanceID: instID,
				Now:              func() time.Time { return now },
				ScanHostProcesses: func() ([]rawOSProcess, error) {
					return []rawOSProcess{rawDaemon, rawTarget}, nil
				},
				InspectLiveProcess: func(pid int) (rawOSProcess, bool) {
					if pid == targetPID {
						claimOnce.Do(func() {
							activeMu.Lock()
							activeOps = []ActiveOperation{{OperationID: opB, AgentID: "agent-b", RuntimeType: "pi"}}
							activeMu.Unlock()
							recordOpB()
						})
						return rawTarget, true
					}
					if pid == daemonPID {
						return rawDaemon, true
					}
					return rawOSProcess{}, false
				},
				ProbeProcessIdentity: func(pid int, startTimeNS int64) rmproc.ProcessProbeStatus {
					if pid == targetPID && startTimeNS == targetStartNS {
						return rmproc.ProbeAlive
					}
					return rmproc.ProbeExited
				},
				SnapshotTrackedLineageWith: snapshotWith,
				ActiveOperations: func() []ActiveOperation {
					activeMu.Lock()
					defer activeMu.Unlock()
					out := make([]ActiveOperation, len(activeOps))
					copy(out, activeOps)
					return out
				},
				SignalVerifiedProcessAtomic: func(pid int, startNS int64, _ bool, runCritical func(send func() error) error) error {
					if pid != targetPID || startNS != targetStartNS {
						return ErrIdentityMismatch
					}
					return runCritical(func() error {
						sentCount.Add(1)
						return nil
					})
				},
			})

			res, err := svc.ExecuteAction(context.Background(), actionReq)
			if err != nil {
				t.Fatalf("ExecuteAction(%s): %v", actionReq.Action, err)
			}
			if sentCount.Load() != 0 {
				t.Fatalf("PID 610 reclaimed by active %s must receive 0 signals on %s, got %d (res=%+v)",
					opB, actionReq.Action, sentCount.Load(), res)
			}
		})
	}

	t.Run("concurrent_race_linearizes_reap_and_opB_reclaim", func(t *testing.T) {
		var regMu sync.Mutex
		tracked := []rmproc.TrackedLineageEntry{{
			PID: targetPID, StartToken: tokenB, OperationID: opA,
			DaemonInstance: instID, DaemonPID: daemonPID,
		}}
		var activeMu sync.Mutex
		activeOps := []ActiveOperation{}

		snapshotWith := func(fn func(entries []rmproc.TrackedLineageEntry)) {
			regMu.Lock()
			defer regMu.Unlock()
			out := make([]rmproc.TrackedLineageEntry, len(tracked))
			copy(out, tracked)
			fn(out)
		}

		var opBClaimed atomic.Bool
		var signaledAfterClaim atomic.Bool
		var sentCount atomic.Int32
		startGate := make(chan struct{})

		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-startGate
			activeMu.Lock()
			activeOps = []ActiveOperation{{OperationID: opB, AgentID: "agent-b", RuntimeType: "pi"}}
			activeMu.Unlock()
			regMu.Lock()
			tracked = []rmproc.TrackedLineageEntry{{
				PID: targetPID, StartToken: tokenB, OperationID: opB,
				DaemonInstance: instID, DaemonPID: daemonPID,
			}}
			opBClaimed.Store(true)
			regMu.Unlock()
		}()

		svc := NewService(Dependencies{
			StateDirectory:   t.TempDir(),
			DaemonPID:        daemonPID,
			DaemonInstanceID: instID,
			Now:              func() time.Time { return now },
			ScanHostProcesses: func() ([]rawOSProcess, error) {
				return []rawOSProcess{rawDaemon, rawTarget}, nil
			},
			InspectLiveProcess: func(pid int) (rawOSProcess, bool) {
				if pid == targetPID {
					return rawTarget, true
				}
				if pid == daemonPID {
					return rawDaemon, true
				}
				return rawOSProcess{}, false
			},
			ProbeProcessIdentity: func(pid int, startTimeNS int64) rmproc.ProcessProbeStatus {
				if pid == targetPID && startTimeNS == targetStartNS && sentCount.Load() == 0 {
					return rmproc.ProbeAlive
				}
				return rmproc.ProbeExited
			},
			SnapshotTrackedLineageWith: snapshotWith,
			ActiveOperations: func() []ActiveOperation {
				activeMu.Lock()
				defer activeMu.Unlock()
				out := make([]ActiveOperation, len(activeOps))
				copy(out, activeOps)
				return out
			},
			SignalVerifiedProcessAtomic: func(pid int, startNS int64, _ bool, runCritical func(send func() error) error) error {
				if pid != targetPID || startNS != targetStartNS {
					return ErrIdentityMismatch
				}
				return runCritical(func() error {
					if opBClaimed.Load() {
						signaledAfterClaim.Store(true)
					}
					sentCount.Add(1)
					return nil
				})
			},
		})

		close(startGate)
		if _, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionReapOrphans}); err != nil {
			t.Fatalf("ExecuteAction(ActionReapOrphans): %v", err)
		}
		wg.Wait()

		if signaledAfterClaim.Load() {
			t.Fatal("Resource Manager delivered signal to PID 610 AFTER op-B reclaimed it")
		}
	})
}
