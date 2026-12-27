package resourcemanager

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	localproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func TestUnparkedResidentProtectsDifferentOpDescendantOutsideRuntimeHome(t *testing.T) {
	t.Parallel()
	now := time.Unix(1_700_010_000, 0)
	startNS := now.Add(-20 * time.Second).UnixNano()
	var signaled []int

	rawProcs := []rawOSProcess{
		{PID: 500, PPID: 1, PGID: 500, StartTimeNS: startNS, Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
		{
			PID: 910, PPID: 500, PGID: 910, StartTimeNS: startNS, Name: "claude", CWD: "/tmp/rt-home-claude", MemoryBytes: 180 << 20,
			Env: map[string]string{
				localproc.EnvManaged:        "1",
				localproc.EnvDaemonInstance: "daemon-500",
				localproc.EnvDaemonPID:      "500",
				localproc.EnvOperationID:    "op-claude-pre-park",
			},
		},
		// Descendant child of the unparked Claude resident carrying a DIFFERENT
		// ended operation tag and running OUTSIDE runtimeHome.
		{
			PID: 911, PPID: 910, PGID: 911, StartTimeNS: startNS, Name: "node", CWD: "/tmp/unrelated-outside-home", MemoryBytes: 90 << 20,
			Env: map[string]string{
				localproc.EnvManaged:        "1",
				localproc.EnvDaemonInstance: "daemon-500",
				localproc.EnvDaemonPID:      "500",
				localproc.EnvOperationID:    "op-different-ended",
			},
		},
	}

	svc := NewService(Dependencies{
		StateDirectory:   t.TempDir(),
		DaemonPID:        500,
		DaemonInstanceID: "daemon-500",
		SampleHostMemory: fixedHostMemory("normal", 24, 12, 0),
		LiveResidents: func() []LiveResident {
			return []LiveResident{{
				PID:          910,
				Provider:     "claude",
				LineageOpID:  "op-claude-pre-park",
				ConsumerOpID: "op-claude-pre-park",
				RuntimeHome:  "/tmp/rt-home-claude",
				Parked:       false,
			}}
		},
		ScanHostProcesses: func() ([]rawOSProcess, error) { return rawProcs, nil },
		VerifyProcessIdentity: func(pid int, gotStartNS int64) bool {
			return (pid == 910 || pid == 911) && gotStartNS == startNS
		},
		SignalProcess: func(pid int, _ bool) error {
			signaled = append(signaled, pid)
			return nil
		},
		Now: func() time.Time { return now },
	})

	snap, err := svc.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	flat := flattenNodes(snap.Processes)
	child := flat[911]
	if child == nil {
		t.Fatalf("expected resident child PID 911 in snapshot, got %+v", flat)
	}
	if child.CanKill || child.IsOrphan {
		t.Fatalf("descendant of unparked Claude resident must be protected (CanKill=false, IsOrphan=false), got %+v", child)
	}

	if _, err := svc.ExecuteAction(context.Background(), ActionRequest{
		Action:      ActionKillTree,
		PID:         911,
		StartTimeNS: startNS,
	}); !errors.Is(err, ErrForbiddenTarget) {
		t.Fatalf("kill_tree on resident descendant err = %v, want ErrForbiddenTarget", err)
	}
	reapRes, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionReapOrphans})
	if err != nil {
		t.Fatal(err)
	}
	if reapRes.RequestedCount != 0 || len(signaled) != 0 {
		t.Fatalf("reap_orphans must not touch unparked resident descendant: res=%+v signaled=%v", reapRes, signaled)
	}
}

func TestCommandSummaryShellOptionAndMultiArgScriptRedaction(t *testing.T) {
	t.Parallel()
	svc := NewService(Dependencies{StateDirectory: t.TempDir(), DaemonPID: 500})
	cases := []struct {
		name        string
		proc        rawOSProcess
		mustNotLeak []string
		mustContain string
	}{
		{
			name: "bash -p -c does not swallow -c",
			proc: rawOSProcess{
				Name: "bash",
				Args: []string{"/bin/bash", "-p", "-c", "echo DEMO_VALUE"},
			},
			mustNotLeak: []string{"DEMO_VALUE", "echo"},
			mustContain: "bash -p -c [REDACTED_SCRIPT]",
		},
		{
			name: "sh -pc combined short flag",
			proc: rawOSProcess{
				Name: "sh",
				Args: []string{"sh", "-pc", "echo SECRET"},
			},
			mustNotLeak: []string{"SECRET", "echo"},
			mustContain: "sh -pc [REDACTED_SCRIPT]",
		},
		{
			name: "bash -u -c and -H -c do not swallow -c",
			proc: rawOSProcess{
				Name: "bash",
				Args: []string{"bash", "-u", "-H", "-c", "echo HIDDEN_VAL", "_", "TRAILING_SECRET"},
			},
			mustNotLeak: []string{"HIDDEN_VAL", "TRAILING_SECRET"},
			mustContain: "bash -u -H -c [REDACTED_SCRIPT]",
		},
		{
			name: "pwsh -Command multi-arg collapses entire tail",
			proc: rawOSProcess{
				Name: "pwsh",
				Args: []string{"pwsh", "-Command", "Write-Output", "DEMO_VALUE"},
			},
			mustNotLeak: []string{"DEMO_VALUE", "Write-Output"},
			mustContain: "pwsh -Command [REDACTED_SCRIPT]",
		},
		{
			name: "powershell -NoProfile -Command multi-arg",
			proc: rawOSProcess{
				Name: "powershell.exe",
				Args: []string{`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`, "-NoProfile", "-Command", "Get-Secret", "TOKEN"},
			},
			mustNotLeak: []string{"TOKEN", "Get-Secret"},
			mustContain: "-NoProfile -Command [REDACTED_SCRIPT]",
		},
		{
			name: "cmd /c multi-arg collapses entire tail",
			proc: rawOSProcess{
				Name: "cmd.exe",
				Args: []string{"cmd", "/c", "echo", "DEMO_VALUE", "&", "set", "KEY=123"},
			},
			mustNotLeak: []string{"DEMO_VALUE", "KEY", "123"},
			mustContain: "cmd /c [REDACTED_SCRIPT]",
		},
		{
			name: "cmd /k multi-arg collapses entire tail",
			proc: rawOSProcess{
				Name: "cmd.exe",
				Args: []string{"cmd.exe", "/k", "set", "SECRET=456"},
			},
			mustNotLeak: []string{"SECRET", "456"},
			mustContain: "/k [REDACTED_SCRIPT]",
		},
		{
			name: "non-shell -p still redacts password argument",
			proc: rawOSProcess{
				Name: "mysql",
				Args: []string{"mysql", "-p", "DB_PASS_123"},
			},
			mustNotLeak: []string{"DB_PASS_123"},
			mustContain: "mysql -p [REDACTED]",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := svc.sanitizeCommandSummary(tc.proc)
			for _, secret := range tc.mustNotLeak {
				if strings.Contains(got, secret) {
					t.Fatalf("summary %q leaked %q", got, secret)
				}
			}
			if !strings.Contains(got, tc.mustContain) {
				t.Fatalf("summary = %q, want substring %q", got, tc.mustContain)
			}
		})
	}
}

func TestKillTreeLiveRevalidationAbortsSIGKILLWhenExecChangesOwnership(t *testing.T) {
	t.Parallel()
	now := time.Unix(1_700_011_000, 0)
	startNS := now.Add(-20 * time.Second).UnixNano()
	execChanged := false
	var sigtermPIDs, sigkillPIDs []int

	svc := NewService(Dependencies{
		StateDirectory:   t.TempDir(),
		DaemonPID:        500,
		DaemonInstanceID: "daemon-500",
		SampleHostMemory: fixedHostMemory("normal", 24, 12, 0),
		IsPIDAlive:       func(pid int) bool { return pid == 500 || pid == 700 },
		ScanHostProcesses: func() ([]rawOSProcess, error) {
			return []rawOSProcess{
				{PID: 500, PPID: 1, PGID: 500, StartTimeNS: startNS, Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
				{
					PID: 850, PPID: 1, PGID: 850, StartTimeNS: startNS, Name: "node", MemoryBytes: 120 << 20,
					Env: map[string]string{
						localproc.EnvManaged:        "1",
						localproc.EnvDaemonInstance: "daemon-dead",
						localproc.EnvDaemonPID:      "999",
						localproc.EnvOperationID:    "op-orphan",
					},
				},
			}, nil
		},
		InspectLiveProcess: func(pid int) (rawOSProcess, bool) {
			if pid == 500 {
				return rawOSProcess{PID: 500, PPID: 1, PGID: 500, StartTimeNS: startNS, Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"}, true
			}
			if pid == 850 {
				if !execChanged {
					return rawOSProcess{
						PID: 850, PPID: 1, PGID: 850, StartTimeNS: startNS, Name: "node", MemoryBytes: 120 << 20,
						Env: map[string]string{
							localproc.EnvManaged:        "1",
							localproc.EnvDaemonInstance: "daemon-dead",
							localproc.EnvDaemonPID:      "999",
							localproc.EnvOperationID:    "op-orphan",
						},
					}, true
				}
				// After SIGTERM, same PID+StartTimeNS exec'd into a live foreign daemon's process!
				return rawOSProcess{
					PID: 850, PPID: 700, PGID: 850, StartTimeNS: startNS, Name: "codex", MemoryBytes: 120 << 20,
					Env: map[string]string{
						localproc.EnvManaged:        "1",
						localproc.EnvDaemonInstance: "daemon-700-live",
						localproc.EnvDaemonPID:      "700",
						localproc.EnvOperationID:    "op-live-foreign",
					},
				}, true
			}
			return rawOSProcess{}, false
		},
		ProbeProcessIdentity: func(pid int, gotStartNS int64) localproc.ProcessProbeStatus {
			if pid == 850 && gotStartNS == startNS {
				return localproc.ProbeAlive
			}
			return localproc.ProbeExited
		},
		SignalVerifiedProcess: func(pid int, gotStartNS int64, force bool, revalidate func() bool) error {
			if gotStartNS != startNS {
				return ErrIdentityMismatch
			}
			if revalidate == nil || !revalidate() {
				return ErrForbiddenTarget
			}
			if !force {
				sigtermPIDs = append(sigtermPIDs, pid)
				execChanged = true
			} else {
				sigkillPIDs = append(sigkillPIDs, pid)
			}
			return nil
		},
		Now: func() time.Time { return now },
	})

	res, err := svc.ExecuteAction(context.Background(), ActionRequest{
		Action:      ActionKillTree,
		PID:         850,
		StartTimeNS: startNS,
	})
	if err != nil {
		t.Fatalf("kill_tree returned unexpected error: %v", err)
	}
	if len(sigtermPIDs) != 1 || sigtermPIDs[0] != 850 {
		t.Fatalf("expected SIGTERM on PID 850, got %v", sigtermPIDs)
	}
	if len(sigkillPIDs) != 0 {
		t.Fatalf("SIGKILL MUST be aborted after live env/ownership changed via exec, got %v", sigkillPIDs)
	}
	if res.OK || res.ConfirmedCount != 0 || res.FailedCount != 1 || res.ReclaimedBytesEstimate != 0 {
		t.Fatalf("unexpected result after post-exec ownership change: %+v", res)
	}
}

func TestReapOrphansNeverSIGKILLsTargetDiscoveredOnlyInRescan(t *testing.T) {
	t.Parallel()
	now := time.Unix(1_700_012_000, 0)
	startNS := now.Add(-20 * time.Second).UnixNano()
	termSent := false
	var sigtermPIDs, sigkillPIDs []int

	svc := NewService(Dependencies{
		StateDirectory:   t.TempDir(),
		DaemonPID:        500,
		DaemonInstanceID: "daemon-500",
		SampleHostMemory: fixedHostMemory("normal", 24, 12, 0),
		IsRecentlyFinishedOp: func(opID string, _ time.Time, _ time.Duration) bool {
			// PID 861 is still within the 5s settlement grace during Round 1, then
			// crosses the grace boundary before the Round-2 rescan!
			return opID == "op-crossing-grace" && !termSent
		},
		ScanHostProcesses: func() ([]rawOSProcess, error) {
			return []rawOSProcess{
				{PID: 500, PPID: 1, PGID: 500, StartTimeNS: startNS, Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
				{
					PID: 860, PPID: 1, PGID: 860, StartTimeNS: startNS, Name: "node", MemoryBytes: 100 << 20,
					Env: map[string]string{localproc.EnvManaged: "1", localproc.EnvDaemonInstance: "daemon-500", localproc.EnvDaemonPID: "500", localproc.EnvOperationID: "op-already-orphan"},
				},
				{
					PID: 861, PPID: 1, PGID: 861, StartTimeNS: startNS, Name: "node", MemoryBytes: 100 << 20,
					Env: map[string]string{localproc.EnvManaged: "1", localproc.EnvDaemonInstance: "daemon-500", localproc.EnvDaemonPID: "500", localproc.EnvOperationID: "op-crossing-grace"},
				},
			}, nil
		},
		ProbeProcessIdentity: func(pid int, gotStartNS int64) localproc.ProcessProbeStatus {
			if pid == 860 && len(sigkillPIDs) > 0 {
				return localproc.ProbeExited
			}
			if (pid == 860 || pid == 861) && gotStartNS == startNS {
				return localproc.ProbeAlive
			}
			return localproc.ProbeExited
		},
		SignalProcess: func(pid int, force bool) error {
			if !force {
				sigtermPIDs = append(sigtermPIDs, pid)
				termSent = true
			} else {
				sigkillPIDs = append(sigkillPIDs, pid)
			}
			return nil
		},
		Now: func() time.Time { return now },
	})

	res, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionReapOrphans})
	if err != nil {
		t.Fatal(err)
	}
	if len(sigtermPIDs) != 1 || sigtermPIDs[0] != 860 {
		t.Fatalf("sigtermPIDs = %v, want [860]", sigtermPIDs)
	}
	if len(sigkillPIDs) != 1 || sigkillPIDs[0] != 860 {
		t.Fatalf("sigkillPIDs = %v, want ONLY [860] (PID 861 discovered only in rescan must NEVER receive SIGKILL without SIGTERM)", sigkillPIDs)
	}
	if !res.OK || res.RequestedCount != 1 || res.ConfirmedCount != 1 {
		t.Fatalf("unexpected reap_orphans result: %+v", res)
	}
}

func TestActionsNeverTreatRescanFailureDisqualificationOrProbeUnknownAsExited(t *testing.T) {
	t.Parallel()
	now := time.Unix(1_700_013_000, 0)
	startNS := now.Add(-20 * time.Second).UnixNano()
	const orphanStartToken = "1700012980.000000"
	orphanProc := rawOSProcess{
		PID: 870, PPID: 1, PGID: 870, StartTimeNS: startNS, StartToken: orphanStartToken, Name: "node", MemoryBytes: 180 << 20,
		Env: map[string]string{localproc.EnvManaged: "1", localproc.EnvDaemonInstance: "daemon-500", localproc.EnvDaemonPID: "500", localproc.EnvOperationID: "op-stale-870"},
	}
	daemonProc := rawOSProcess{PID: 500, PPID: 1, PGID: 500, StartTimeNS: startNS, Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"}

	t.Run("rescan_failure_reports_failed_not_ok", func(t *testing.T) {
		termSent := false
		svc := NewService(Dependencies{
			StateDirectory:   t.TempDir(),
			DaemonPID:        500,
			DaemonInstanceID: "daemon-500",
			SampleHostMemory: fixedHostMemory("normal", 24, 12, 0),
			ScanHostProcesses: func() ([]rawOSProcess, error) {
				if termSent {
					return nil, errors.New("scan EIO")
				}
				return []rawOSProcess{daemonProc, orphanProc}, nil
			},
			ProbeProcessIdentity: func(pid int, gotStartNS int64) localproc.ProcessProbeStatus {
				if pid == 870 && gotStartNS == startNS {
					return localproc.ProbeAlive
				}
				return localproc.ProbeExited
			},
			SignalProcess: func(_ int, force bool) error {
				if !force {
					termSent = true
				}
				return nil
			},
			Now: func() time.Time { return now },
		})

		res, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionReapOrphans})
		if err != nil {
			t.Fatal(err)
		}
		if res.OK || res.RequestedCount != 1 || res.ConfirmedCount != 0 || res.FailedCount != 1 || res.ReclaimedBytesEstimate != 0 {
			t.Fatalf("rescan failure result = %+v, want ok=false confirmed=0 failed=1 reclaimed=0", res)
		}
		if len(res.Failures) == 0 || res.Failures[0].Code != "rescan_failed" {
			t.Fatalf("expected rescan_failed failure code, got %+v", res.Failures)
		}
		if h := svc.Health(); h.KnownOrphanCount != 1 {
			t.Fatalf("known orphan cache must retain surviving orphan after rescan error, got %+v", h)
		}
	})

	t.Run("disqualified_live_target_reports_failed_not_ok", func(t *testing.T) {
		becameResident := false
		svc := NewService(Dependencies{
			StateDirectory:   t.TempDir(),
			DaemonPID:        500,
			DaemonInstanceID: "daemon-500",
			SampleHostMemory: fixedHostMemory("normal", 24, 12, 0),
			LiveResidents: func() []LiveResident {
				if !becameResident {
					return nil
				}
				return []LiveResident{{PID: 870, Provider: "codex", LineageOpID: "op-stale-870", Parked: false, ConsumerOpID: "op-new"}}
			},
			ScanHostProcesses: func() ([]rawOSProcess, error) {
				return []rawOSProcess{daemonProc, orphanProc}, nil
			},
			ProbeProcessIdentity: func(pid int, gotStartNS int64) localproc.ProcessProbeStatus {
				if pid == 870 && gotStartNS == startNS {
					return localproc.ProbeAlive
				}
				return localproc.ProbeExited
			},
			SignalProcess: func(_ int, force bool) error {
				if !force {
					becameResident = true
				}
				return nil
			},
			Now: func() time.Time { return now },
		})

		res, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionReapOrphans})
		if err != nil {
			t.Fatal(err)
		}
		if res.OK || res.RequestedCount != 1 || res.ConfirmedCount != 0 || res.FailedCount != 1 || res.ReclaimedBytesEstimate != 0 {
			t.Fatalf("disqualified live target result = %+v, want ok=false confirmed=0 failed=1 reclaimed=0", res)
		}
		if len(res.Failures) == 0 || res.Failures[0].Code != "target_protected" {
			t.Fatalf("expected target_protected failure code, got %+v", res.Failures)
		}
	})

	t.Run("probe_unknown_read_error_never_counted_as_exited", func(t *testing.T) {
		afterTerm := false
		singleScanMiss := false
		probeStatus := localproc.ProbeUnknown
		lookupCalls := 0
		lookupReused := false
		svc := NewService(Dependencies{
			StateDirectory:   t.TempDir(),
			DaemonPID:        500,
			DaemonInstanceID: "daemon-500",
			SampleHostMemory: fixedHostMemory("normal", 24, 12, 0),
			ScanHostProcesses: func() ([]rawOSProcess, error) {
				if singleScanMiss {
					return []rawOSProcess{daemonProc}, nil
				}
				return []rawOSProcess{daemonProc, orphanProc}, nil
			},
			LookupSingleProcess: func(pid int) (int64, string, int64, bool) {
				lookupCalls++
				if pid != 870 {
					return 0, "", 0, false
				}
				if lookupReused {
					return startNS + 9999, "1700099999.000001", 64 << 20, true
				}
				if !afterTerm {
					return startNS, orphanStartToken, 180 << 20, true
				}
				// Consecutive read error (!ok) matching ProbeUnknown on a real host.
				return 0, "", 0, false
			},
			ProbeProcessIdentity: func(pid int, gotStartNS int64) localproc.ProcessProbeStatus {
				if pid == 870 && gotStartNS == startNS {
					if !afterTerm {
						return localproc.ProbeAlive
					}
					return probeStatus
				}
				return localproc.ProbeExited
			},
			SignalProcess: func(_ int, force bool) error {
				if !force {
					afterTerm = true
				}
				return nil
			},
			Now: func() time.Time { return now },
		})

		treeRes, err := svc.ExecuteAction(context.Background(), ActionRequest{
			Action:      ActionTerminateTree,
			PID:         870,
			StartTimeNS: startNS,
		})
		if err != nil {
			t.Fatal(err)
		}
		if treeRes.OK || treeRes.ConfirmedCount != 0 || treeRes.FailedCount != 1 || treeRes.ReclaimedBytesEstimate != 0 || treeRes.ErrorCode != "probe_error" {
			t.Fatalf("terminate_tree on ProbeUnknown = %+v, want ok=false confirmed=0 failed=1 reclaimed=0 error_code=probe_error", treeRes)
		}

		afterTerm = false
		reapRes, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionReapOrphans})
		if err != nil {
			t.Fatal(err)
		}
		if reapRes.OK || reapRes.ConfirmedCount != 0 || reapRes.FailedCount != 1 || reapRes.ReclaimedBytesEstimate != 0 || reapRes.ErrorCode != "probe_error" {
			t.Fatalf("reap_orphans on ProbeUnknown = %+v, want ok=false confirmed=0 failed=1 reclaimed=0 error_code=probe_error", reapRes)
		}
		// Health() MUST hit LookupSingleProcess and still retain the cached orphan
		// with its StartToken when both probe (ProbeUnknown) and lookup (!ok) fail.
		beforeLookup := lookupCalls
		if h := svc.Health(); h.KnownOrphanCount != 1 || h.KnownOrphanBytes != 180<<20 {
			t.Fatalf("known orphan cache must retain ProbeUnknown orphan even when LookupSingleProcess returns !ok, got %+v", h)
		}
		if lookupCalls <= beforeLookup {
			t.Fatalf("expected Health() to exercise LookupSingleProcess path (calls=%d)", lookupCalls)
		}

		// A subsequent Snapshot() that misses PID 870 in a single scan MUST also
		// retain the cached orphan (carrying its StartToken) while probe is ProbeUnknown.
		singleScanMiss = true
		if _, err := svc.Snapshot(); err != nil {
			t.Fatal(err)
		}
		if h := svc.Health(); h.KnownOrphanCount != 1 || h.KnownOrphanBytes != 180<<20 {
			t.Fatalf("single-scan miss with ProbeUnknown cleared cached orphan, got %+v", h)
		}
		svc.stateMu.Lock()
		cachedToken := svc.knownOrphans[870].startToken
		svc.stateMu.Unlock()
		if cachedToken != orphanStartToken {
			t.Fatalf("retained orphan lost StartToken: got %q, want %q", cachedToken, orphanStartToken)
		}

		// Once LookupSingleProcess positively succeeds with a different StartToken
		// (PID reuse) or ProbeProcessIdentity returns ProbeExited, Health() prunes it.
		lookupReused = true
		if h := svc.Health(); h.KnownOrphanCount != 0 || h.KnownOrphanBytes != 0 {
			t.Fatalf("expected Health() to prune orphan after positive PID reuse proof, got %+v", h)
		}
	})
}
