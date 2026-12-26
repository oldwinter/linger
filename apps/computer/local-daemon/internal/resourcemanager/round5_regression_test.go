package resourcemanager

import (
	"context"
	"sync"
	"testing"
	"time"

	rmproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func TestActionsProtectUntaggedActiveOpFromLineageRegistry(t *testing.T) {
	t.Parallel()
	const (
		daemonPID = 500
		instID    = "daemon-500-local"
		opA       = "op-A"
		opB       = "op-B"
	)
	now := time.Unix(1_700_050_000, 0)
	t810 := now.Add(-30 * time.Second).UnixNano()
	t811 := now.Add(-20 * time.Second).UnixNano()

	t.Run("reap_orphans live revalidation vetoes untagged active op-B via lineage registry", func(t *testing.T) {
		var mu sync.Mutex
		registeredToB := false
		var signaled []int

		orphanProc := rawOSProcess{
			PID:         810,
			PPID:        1,
			StartTimeNS: t810,
			StartToken:  "tok-810",
			Name:        "sleep",
			MemoryBytes: 64 << 20,
		}
		daemonProc := rawOSProcess{
			PID:         daemonPID,
			PPID:        1,
			StartTimeNS: now.Add(-time.Hour).UnixNano(),
			StartToken:  "tok-daemon",
			Name:        "linger-computer-daemon",
			ExecPath:    "/bin/linger-computer-daemon",
		}

		svc := NewService(Dependencies{
			StateDirectory:   t.TempDir(),
			DaemonPID:        daemonPID,
			DaemonInstanceID: instID,
			Now:              func() time.Time { return now },
			ActiveOperations: func() []ActiveOperation {
				return []ActiveOperation{{OperationID: opB, AgentID: "agent-b", RuntimeType: "codex"}}
			},
			TrackedLineageEntries: func() []rmproc.TrackedLineageEntry {
				mu.Lock()
				toB := registeredToB
				mu.Unlock()
				if toB {
					// Include stale op-A entry first to verify ALL matching entries are scanned.
					return []rmproc.TrackedLineageEntry{
						{PID: 810, StartToken: "tok-810", OperationID: opA, DaemonInstance: instID, DaemonPID: daemonPID},
						{PID: 810, StartToken: "tok-810", OperationID: opB, DaemonInstance: instID, DaemonPID: daemonPID},
					}
				}
				return []rmproc.TrackedLineageEntry{
					{PID: 810, StartToken: "tok-810", OperationID: opA, DaemonInstance: instID, DaemonPID: daemonPID},
				}
			},
			ScanHostProcesses: func() ([]rawOSProcess, error) {
				return []rawOSProcess{daemonProc, orphanProc}, nil
			},
			InspectLiveProcess: func(pid int) (rawOSProcess, bool) {
				if pid == 810 {
					// Concurrent handoff: op-B claims PID 810 in the lineage registry
					// right before signaling while PID 810 still has no LINGERX_OP_ID env.
					mu.Lock()
					registeredToB = true
					mu.Unlock()
					return orphanProc, true
				}
				if pid == daemonPID {
					return daemonProc, true
				}
				return rawOSProcess{}, false
			},
			ProbeProcessIdentity: func(pid int, startNS int64) rmproc.ProcessProbeStatus {
				if pid == 810 && startNS == t810 {
					return rmproc.ProbeAlive
				}
				return rmproc.ProbeExited
			},
			SignalVerifiedProcess: func(pid int, _ int64, _ bool, revalidate func() bool) error {
				if revalidate == nil || !revalidate() {
					return ErrForbiddenTarget
				}
				signaled = append(signaled, pid)
				return nil
			},
		})

		res, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionReapOrphans})
		if err != nil {
			t.Fatalf("execReapOrphans returned error: %v", err)
		}
		if len(signaled) != 0 {
			t.Fatalf("expected 0 signals to untagged active op-B PID 810, got %v", signaled)
		}
		if res.ConfirmedCount != 0 || res.OK {
			t.Fatalf("expected protected failure result, got %+v", res)
		}
	})

	t.Run("untagged child of untagged active op-B ancestor is protected in attribution and live revalidation", func(t *testing.T) {
		var signaled []int
		daemonProc := rawOSProcess{
			PID:         daemonPID,
			PPID:        1,
			StartTimeNS: now.Add(-time.Hour).UnixNano(),
			StartToken:  "tok-daemon",
			Name:        "linger-computer-daemon",
			ExecPath:    "/bin/linger-computer-daemon",
		}
		parentB := rawOSProcess{
			PID:         810,
			PPID:        daemonPID,
			StartTimeNS: t810,
			StartToken:  "tok-810",
			Name:        "sh",
		}
		// Child 811 has stale op-A env, while its untagged parent 810 is tracked under active op-B.
		childUnderB := rawOSProcess{
			PID:         811,
			PPID:        810,
			StartTimeNS: t811,
			StartToken:  "tok-811",
			Name:        "worker",
			Env: map[string]string{
				rmproc.EnvManaged:        "1",
				rmproc.EnvDaemonInstance: instID,
				rmproc.EnvDaemonPID:      "500",
				rmproc.EnvOperationID:    opA,
			},
		}

		svc := NewService(Dependencies{
			StateDirectory:   t.TempDir(),
			DaemonPID:        daemonPID,
			DaemonInstanceID: instID,
			Now:              func() time.Time { return now },
			ActiveOperations: func() []ActiveOperation {
				return []ActiveOperation{{OperationID: opB, AgentID: "agent-b"}}
			},
			TrackedLineageEntries: func() []rmproc.TrackedLineageEntry {
				return []rmproc.TrackedLineageEntry{
					{PID: 810, StartToken: "tok-810", OperationID: opB, DaemonInstance: instID, DaemonPID: daemonPID},
				}
			},
			ScanHostProcesses: func() ([]rawOSProcess, error) {
				return []rawOSProcess{daemonProc, parentB, childUnderB}, nil
			},
			InspectLiveProcess: func(pid int) (rawOSProcess, bool) {
				switch pid {
				case 810:
					return parentB, true
				case 811:
					return childUnderB, true
				case daemonPID:
					return daemonProc, true
				default:
					return rawOSProcess{}, false
				}
			},
			ProbeProcessIdentity: func(pid int, startNS int64) rmproc.ProcessProbeStatus {
				if (pid == 810 && startNS == t810) || (pid == 811 && startNS == t811) {
					return rmproc.ProbeAlive
				}
				return rmproc.ProbeExited
			},
			SignalVerifiedProcess: func(pid int, _ int64, _ bool, revalidate func() bool) error {
				if revalidate == nil || !revalidate() {
					return ErrForbiddenTarget
				}
				signaled = append(signaled, pid)
				return nil
			},
		})

		// Direct live revalidation on a synthetic attributedProcess for 811 must veto.
		syntheticAP := &attributedProcess{
			raw:             childUnderB,
			category:        CategoryOrphans,
			ownershipSource: rmproc.OwnershipManagedEnv,
			operationID:     opA,
			isOrphan:        true,
			canKill:         true,
			killScope:       KillScopeTree,
			ancestorPIDs:    []int{810, daemonPID},
		}
		if svc.revalidateTargetLive(syntheticAP, true) {
			t.Fatal("revalidateTargetLive must veto child 811 whose untagged parent 810 is tracked under active op-B")
		}

		if _, err := svc.ExecuteAction(context.Background(), ActionRequest{
			Action:      ActionKillTree,
			PID:         811,
			StartTimeNS: t811,
		}); err == nil {
			t.Fatal("expected kill_tree on child 811 under active op-B ancestor to be rejected")
		}
		if len(signaled) != 0 {
			t.Fatalf("expected 0 signals to child 811 under active op-B ancestor, got %v", signaled)
		}
	})
}

func TestExecReapOrphansRetainsCacheOnRescanMissAndProbeUnknownUntilExited(t *testing.T) {
	t.Parallel()
	const (
		daemonPID = 500
		instID    = "daemon-500-local"
	)
	now := time.Unix(1_700_060_000, 0)
	t850 := now.Add(-60 * time.Second).UnixNano()

	daemonProc := rawOSProcess{
		PID:         daemonPID,
		PPID:        1,
		StartTimeNS: now.Add(-time.Hour).UnixNano(),
		StartToken:  "tok-daemon",
		Name:        "linger-computer-daemon",
		ExecPath:    "/bin/linger-computer-daemon",
	}
	orphan850 := rawOSProcess{
		PID:         850,
		PPID:        1,
		StartTimeNS: t850,
		StartToken:  "tok-850",
		Name:        "orphan-worker",
		MemoryBytes: 128 << 20,
		Env: map[string]string{
			rmproc.EnvManaged:        "1",
			rmproc.EnvDaemonInstance: instID,
			rmproc.EnvDaemonPID:      "500",
			rmproc.EnvOperationID:    "op-ended",
		},
	}

	t.Run("rescan miss retains cached orphan with ProbeAlive and ProbeUnknown until ProbeExited", func(t *testing.T) {
		scanCall := 0
		probeStatus := rmproc.ProbeAlive
		lookupOK := true
		var sigs []bool

		svc := NewService(Dependencies{
			StateDirectory:   t.TempDir(),
			DaemonPID:        daemonPID,
			DaemonInstanceID: instID,
			Now:              func() time.Time { return now },
			ScanHostProcesses: func() ([]rawOSProcess, error) {
				scanCall++
				// Call 1: initial Snapshot populates knownOrphans.
				// Call 2: Round-1 execReapOrphans finds orphan850 and sends SIGTERM.
				// Call 3: Round-2 rescan misses orphan850 (single-scan miss!).
				if scanCall <= 2 {
					return []rawOSProcess{daemonProc, orphan850}, nil
				}
				return []rawOSProcess{daemonProc}, nil
			},
			InspectLiveProcess: func(pid int) (rawOSProcess, bool) {
				if pid == 850 {
					return orphan850, true
				}
				if pid == daemonPID {
					return daemonProc, true
				}
				return rawOSProcess{}, false
			},
			ProbeProcessIdentity: func(pid int, startNS int64) rmproc.ProcessProbeStatus {
				if pid == 850 && startNS == t850 {
					return probeStatus
				}
				return rmproc.ProbeExited
			},
			LookupSingleProcess: func(pid int) (int64, string, int64, bool) {
				if pid == 850 && lookupOK {
					return t850, "tok-850", orphan850.MemoryBytes, true
				}
				return 0, "", 0, false
			},
			SignalVerifiedProcess: func(_ int, _ int64, force bool, revalidate func() bool) error {
				if revalidate == nil || !revalidate() {
					return ErrForbiddenTarget
				}
				sigs = append(sigs, force)
				return nil
			},
		})

		if _, err := svc.Snapshot(); err != nil {
			t.Fatalf("Snapshot failed: %v", err)
		}
		if h := svc.Health(); h.KnownOrphanCount != 1 {
			t.Fatalf("expected KnownOrphanCount=1 after Snapshot, got %d", h.KnownOrphanCount)
		}

		res, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionReapOrphans})
		if err != nil {
			t.Fatalf("execReapOrphans error: %v", err)
		}
		if len(sigs) != 1 || sigs[0] {
			t.Fatalf("expected only SIGTERM (no blind SIGKILL after rescan miss), got force=%v", sigs)
		}
		if res.OK || res.ConfirmedCount != 0 || res.FailedCount != 1 {
			t.Fatalf("expected failed reap on rescan miss with ProbeAlive survivor, got %+v", res)
		}
		if len(res.Failures) == 0 || res.Failures[0].Code != "rescan_missed" {
			t.Fatalf("expected failure code rescan_missed, got %+v", res.Failures)
		}
		if h := svc.Health(); h.KnownOrphanCount != 1 {
			t.Fatalf("cached orphan must be retained after rescan miss while ProbeAlive, got KnownOrphanCount=%d", h.KnownOrphanCount)
		}

		// Transition probe to ProbeUnknown and lookup failure; orphan MUST remain cached.
		probeStatus = rmproc.ProbeUnknown
		lookupOK = false
		if _, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionReapOrphans}); err != nil {
			t.Fatalf("second execReapOrphans error: %v", err)
		}
		if h := svc.Health(); h.KnownOrphanCount != 1 {
			t.Fatalf("cached orphan must be retained when scan misses and probe returns ProbeUnknown, got %d", h.KnownOrphanCount)
		}

		// Only once ProbeExited is returned should the cached orphan be cleared.
		probeStatus = rmproc.ProbeExited
		if _, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionReapOrphans}); err != nil {
			t.Fatalf("third execReapOrphans error: %v", err)
		}
		if h := svc.Health(); h.KnownOrphanCount != 0 {
			t.Fatalf("cached orphan must be cleared once ProbeExited is confirmed, got %d", h.KnownOrphanCount)
		}
	})

	t.Run("transient InspectLiveProcess miss during reap retains orphan cache on ProbeUnknown", func(t *testing.T) {
		probeStatus := rmproc.ProbeUnknown
		svc := NewService(Dependencies{
			StateDirectory:   t.TempDir(),
			DaemonPID:        daemonPID,
			DaemonInstanceID: instID,
			Now:              func() time.Time { return now },
			ScanHostProcesses: func() ([]rawOSProcess, error) {
				return []rawOSProcess{daemonProc, orphan850}, nil
			},
			InspectLiveProcess: func(pid int) (rawOSProcess, bool) {
				// Transient inspect miss on 850.
				if pid == daemonPID {
					return daemonProc, true
				}
				return rawOSProcess{}, false
			},
			ProbeProcessIdentity: func(pid int, startNS int64) rmproc.ProcessProbeStatus {
				if pid == 850 && startNS == t850 {
					return probeStatus
				}
				return rmproc.ProbeExited
			},
			LookupSingleProcess: func(int) (int64, string, int64, bool) {
				return 0, "", 0, false
			},
			SignalVerifiedProcess: func(_ int, _ int64, _ bool, revalidate func() bool) error {
				if revalidate == nil || !revalidate() {
					return ErrForbiddenTarget
				}
				t.Fatal("must not signal when InspectLiveProcess missed target")
				return nil
			},
		})

		if _, err := svc.Snapshot(); err != nil {
			t.Fatalf("Snapshot failed: %v", err)
		}
		res, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionReapOrphans})
		if err != nil {
			t.Fatalf("execReapOrphans error: %v", err)
		}
		if res.OK || res.ConfirmedCount != 0 {
			t.Fatalf("expected unconfirmed reap when InspectLiveProcess missed target, got %+v", res)
		}
		if h := svc.Health(); h.KnownOrphanCount != 1 {
			t.Fatalf("cached orphan must be retained on transient InspectLiveProcess miss + ProbeUnknown, got %d", h.KnownOrphanCount)
		}

		probeStatus = rmproc.ProbeExited
		if h := svc.Health(); h.KnownOrphanCount != 0 {
			t.Fatalf("cached orphan must clear after ProbeExited, got %d", h.KnownOrphanCount)
		}
	})
}
