//go:build darwin || linux

package resourcemanager

import (
	"context"
	"sync"
	"testing"
	"time"

	rmproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func TestRevalidateTargetLiveReadsTrackedLineageBeforeActiveOperations(t *testing.T) {
	t.Parallel()
	const (
		daemonPID = 500
		instID    = "daemon-500-rm-toctou"
		opA       = "op-A-dead"
		opB       = "op-B-live"
		targetPID = 610
		tokenB    = "1700060210.222222"
	)

	now := time.Unix(1_700_060_300, 0).UTC()
	targetStartNS := now.Add(-30 * time.Second).UnixNano()

	var mu sync.Mutex
	activeOps := []ActiveOperation{}
	tracked := []rmproc.TrackedLineageEntry{
		{
			PID:            targetPID,
			StartToken:     tokenB,
			OperationID:    opA,
			DaemonInstance: instID,
			DaemonPID:      daemonPID,
		},
	}
	bActivated := false
	inPreSignalRevalidate := false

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
				mu.Lock()
				inPreSignalRevalidate = true
				mu.Unlock()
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
		TrackedLineageEntries: func() []rmproc.TrackedLineageEntry {
			mu.Lock()
			defer mu.Unlock()
			if inPreSignalRevalidate && !bActivated {
				// Exact TOCTOU interleaving: right before pre-signal
				// TrackedLineageEntries returns, op-B activates in
				// ActiveOperations and claims (610, tokenB) in the registry.
				bActivated = true
				activeOps = []ActiveOperation{{OperationID: opB, AgentID: "agent-b", RuntimeType: "codex"}}
				tracked = []rmproc.TrackedLineageEntry{{
					PID:            targetPID,
					StartToken:     tokenB,
					OperationID:    opB,
					DaemonInstance: instID,
					DaemonPID:      daemonPID,
				}}
			}
			out := make([]rmproc.TrackedLineageEntry, len(tracked))
			copy(out, tracked)
			return out
		},
		ActiveOperations: func() []ActiveOperation {
			mu.Lock()
			defer mu.Unlock()
			out := make([]ActiveOperation, len(activeOps))
			copy(out, activeOps)
			return out
		},
		SignalVerifiedProcess: func(pid int, _ int64, _ bool, revalidate func() bool) error {
			if revalidate == nil || !revalidate() {
				return ErrForbiddenTarget
			}
			signaled++
			return nil
		},
	})

	// Full ExecuteAction(ActionReapOrphans) path: initially 610 looks like a
	// dead op-A orphan during scan, then during pre-signal revalidation op-B
	// activates and claims 610 right when TrackedLineageEntries is read.
	res, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionReapOrphans})
	if err != nil {
		t.Fatalf("ExecuteAction(ActionReapOrphans): %v", err)
	}
	if signaled != 0 {
		t.Fatalf("TOCTOU kill: expected 0 signals to newly active op-B target, got %d", signaled)
	}
	if res.ConfirmedCount != 0 || res.OK {
		t.Fatalf("expected protected failure result, got %+v", res)
	}

	// Direct isTargetStillEligible interleaving check as well.
	mu.Lock()
	bActivated = false
	inPreSignalRevalidate = true
	activeOps = nil
	tracked = []rmproc.TrackedLineageEntry{{
		PID:            targetPID,
		StartToken:     tokenB,
		OperationID:    opA,
		DaemonInstance: instID,
		DaemonPID:      daemonPID,
	}}
	mu.Unlock()

	ap := &attributedProcess{
		raw:             rawTarget,
		category:        CategoryOrphans,
		ownershipSource: rmproc.OwnershipNativeLease,
		operationID:     opA,
		canKill:         true,
		isOrphan:        true,
	}
	if svc.isTargetStillEligible(ap, true) {
		t.Fatal("expected isTargetStillEligible to return false when op-B activates before registry read completes")
	}
}
