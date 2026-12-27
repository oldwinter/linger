//go:build darwin || linux

package resourcemanager

import (
	"context"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	rmproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func TestResourceManagerAtomicLineageRegistryAndActiveOpsRevalidation(t *testing.T) {
	t.Parallel()
	const (
		daemonPID = 500
		instID    = "daemon-500-rm-r7-atomic"
		opA       = "op-A-expired"
		opB       = "op-B-live"
		targetPID = 610
		tokenB    = "1700070210.222222"
	)

	now := time.Unix(1_700_070_300, 0).UTC()
	targetStartNS := now.Add(-30 * time.Second).UnixNano()

	// Model the production lock hierarchy: regMu (lineageRegistry.mu) ->
	// activeMu (daemon.activeMu), never reversed.
	var regMu sync.Mutex
	tracked := []rmproc.TrackedLineageEntry{
		{
			PID:            targetPID,
			StartToken:     tokenB,
			OperationID:    opA,
			DaemonInstance: instID,
			DaemonPID:      daemonPID,
		},
	}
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
		tracked = []rmproc.TrackedLineageEntry{
			{
				PID:            targetPID,
				StartToken:     tokenB,
				OperationID:    opB,
				DaemonInstance: instID,
				DaemonPID:      daemonPID,
			},
		}
	}

	rawDaemon := rawOSProcess{
		PID:         daemonPID,
		PPID:        1,
		PGID:        daemonPID,
		StartTimeNS: now.Add(-time.Hour).UnixNano(),
		StartToken:  "1.0",
		Name:        "linger-computer-daemon",
		ExecPath:    "/bin/linger-computer-daemon",
	}
	rawTarget := rawOSProcess{
		PID:         targetPID,
		PPID:        1,
		PGID:        601,
		StartTimeNS: targetStartNS,
		StartToken:  tokenB,
		Name:        "sleep",
		MemoryBytes: 64 << 20,
	}

	var activeCalls atomic.Int32
	bAttemptStarted := make(chan struct{})
	bClaimed := make(chan struct{})
	var tornObserved atomic.Bool
	signaled := 0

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
			if pid == targetPID && startTimeNS == targetStartNS {
				return rmproc.ProbeAlive
			}
			return rmproc.ProbeExited
		},
		SnapshotTrackedLineageWith: snapshotWith,
		ActiveOperations: func() []ActiveOperation {
			if activeCalls.Add(1) == 1 {
				// While SnapshotTrackedLineageWith holds regMu and invokes
				// ActiveOperations, concurrently activate op-B and attempt to
				// re-register (610, tokenB) under op-B. recordOpB MUST block on
				// regMu until SnapshotTrackedLineageWith returns (no torn pair,
				// no deadlock).
				activeMu.Lock()
				activeOps = []ActiveOperation{{OperationID: opB, AgentID: "agent-b", RuntimeType: "codex"}}
				activeMu.Unlock()
				go func() {
					close(bAttemptStarted)
					recordOpB()
					close(bClaimed)
				}()
				<-bAttemptStarted
				select {
				case <-bClaimed:
					tornObserved.Store(true)
				case <-time.After(25 * time.Millisecond):
				}
			}
			activeMu.Lock()
			defer activeMu.Unlock()
			out := make([]ActiveOperation, len(activeOps))
			copy(out, activeOps)
			return out
		},
		SignalVerifiedProcess: func(pid int, _ int64, _ bool, revalidate func() bool) error {
			<-bClaimed
			if revalidate == nil || !revalidate() {
				return ErrForbiddenTarget
			}
			signaled++
			return nil
		},
	})

	done := make(chan struct{})
	var (
		res ActionResult
		err error
	)
	go func() {
		defer close(done)
		res, err = svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionReapOrphans})
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("deadlock detected in Resource Manager atomic revalidation")
	}
	<-bClaimed

	if err != nil {
		t.Fatalf("ExecuteAction(ActionReapOrphans): %v", err)
	}
	if tornObserved.Load() {
		t.Fatal("torn snapshot detected: recordOpB completed while ActiveOperations ran outside regMu")
	}
	if signaled != 0 {
		t.Fatalf("PID 610 claimed by newly active op-B must receive 0 signals, got %d (res=%+v)", signaled, res)
	}
}

func TestDaemonStartedAtMsUsesRealOSProcessBirthTime(t *testing.T) {
	t.Parallel()
	wantOSStartMs, ok := lookupProcessStartTimeMsPlatform(os.Getpid())
	if !ok || wantOSStartMs <= 0 {
		t.Fatalf("expected OS start time for current PID %d", os.Getpid())
	}
	// Construct Service with a fake future constructor clock (+10 minutes) to
	// prove daemon_started_at_ms reflects the real OS birth time of os.Getpid()
	// rather than Service construction time.
	fakeFutureNow := time.UnixMilli(wantOSStartMs).Add(10 * time.Minute)
	svc := NewService(Dependencies{
		StateDirectory: t.TempDir(),
		DaemonPID:      os.Getpid(),
		Now:            func() time.Time { return fakeFutureNow },
	})
	health := svc.Health()
	if health.DaemonStartedAtMs != wantOSStartMs {
		t.Fatalf("DaemonStartedAtMs = %d, want real OS birth time %d (not fake Now %d)",
			health.DaemonStartedAtMs, wantOSStartMs, fakeFutureNow.UnixMilli())
	}
}
