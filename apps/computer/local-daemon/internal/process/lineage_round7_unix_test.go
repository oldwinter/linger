//go:build darwin || linux

package process

import (
	"errors"
	"os/exec"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func TestLineageAtomicRegistryActiveOpsNoTornSnapshotOrDeadlock(t *testing.T) {
	const (
		selfPID = 500
		instID  = "daemon-500-r7-atomic"
		opA     = "op-A-expired"
		opB     = "op-B-active"
		tokenA  = "1700070101.111111"
		tokenB  = "1700070110.222222"
	)

	var activeMu sync.Mutex
	activeSet := map[string]bool{}
	readActiveOps := func() map[string]bool {
		activeMu.Lock()
		defer activeMu.Unlock()
		out := make(map[string]bool, len(activeSet))
		for k, v := range activeSet {
			out[k] = v
		}
		return out
	}

	store := &lineageRegistryStore{
		dir:         t.TempDir(),
		entries:     make(map[string]lineageRegistryEntry),
		probeFn:     func(int, string) ProcessProbeStatus { return ProbeAlive },
		activeOpsFn: readActiveOps,
	}
	// Pre-populate expired op-A record for untagged process (610, tokenB).
	store.recordBatch([]lineageRegistryEntry{
		{PID: 610, StartToken: tokenB, OperationID: opA, DaemonInstance: instID, DaemonPID: selfPID},
	})

	daemonPIDStr := strconv.Itoa(selfPID)
	snapshot := []lineageProcessInfo{
		{PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "1700000000.000001", Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
		{
			PID: 601, PPID: selfPID, PGID: 601, StartToken: tokenA, Name: "worker-a",
			Env: map[string]string{
				EnvManaged:        "1",
				EnvDaemonInstance: instID,
				EnvDaemonPID:      daemonPIDStr,
				EnvOperationID:    opA,
			},
		},
		{PID: 610, PPID: 601, PGID: 601, StartToken: tokenB, Name: "sleep"},
	}
	byPIDInfo := make(map[int]lineageProcessInfo, len(snapshot))
	for _, p := range snapshot {
		byPIDInfo[p.PID] = p
	}

	var activeCalls atomic.Int32
	bClaimed := make(chan struct{})
	bAttemptStarted := make(chan struct{})
	var tornObserved atomic.Bool

	signaledPIDs := make(map[int]int)
	var sigMu sync.Mutex

	ops := lineageReapOps{
		selfPID:              selfPID,
		termGrace:            5 * time.Millisecond,
		killGrace:            5 * time.Millisecond,
		snapshot:             func() ([]lineageProcessInfo, error) { return snapshot, nil },
		snapshotRegistryWith: store.snapshotWith,
		inspectPID: func(pid int) (lineageProcessInfo, bool) {
			p, ok := byPIDInfo[pid]
			return p, ok
		},
		probe: func(pid int, startToken string) ProcessProbeStatus {
			sigMu.Lock()
			signaled := signaledPIDs[pid] > 0
			sigMu.Unlock()
			if p, ok := byPIDInfo[pid]; ok && p.StartToken == startToken {
				if signaled {
					return ProbeExited
				}
				return ProbeAlive
			}
			return ProbeExited
		},
		activeOps: func() map[string]bool {
			if activeCalls.Add(1) == 1 {
				// Exact Codex R7 interleaving: when activeOps fires, op-B
				// activates and concurrently attempts to re-register (610, tokenB).
				// Because activeOps executes INSIDE store.mu, recordBatch MUST
				// serialize behind store.mu (no torn snapshot, no deadlock).
				activeMu.Lock()
				activeSet[opB] = true
				activeMu.Unlock()
				go func() {
					close(bAttemptStarted)
					store.recordBatch([]lineageRegistryEntry{
						{PID: 610, StartToken: tokenB, OperationID: opB, DaemonInstance: instID, DaemonPID: selfPID},
					})
					close(bClaimed)
				}()
				<-bAttemptStarted
				select {
				case <-bClaimed:
					// If recordBatch finished while activeOps was running, store.mu
					// was NOT held across both reads (torn read window!).
					tornObserved.Store(true)
				case <-time.After(25 * time.Millisecond):
					// Expected: recordBatch is blocked waiting on store.mu.
				}
			}
			return readActiveOps()
		},
		isAlive: func(pid int, _ map[int]lineageProcessInfo) bool {
			_, ok := byPIDInfo[pid]
			return ok
		},
		signalProc: func(pid int, _ string, _ syscall.Signal, revalidate func() bool) bool {
			if pid == 610 {
				// Ensure op-B's concurrent re-registration has succeeded before
				// pre-signal revalidation evaluates PID 610.
				select {
				case <-bClaimed:
				case <-time.After(2 * time.Second):
					t.Error("timed out waiting for op-B recordBatch after store.mu unlock")
					return false
				}
			}
			if revalidate == nil || !revalidate() {
				return false
			}
			sigMu.Lock()
			signaledPIDs[pid]++
			sigMu.Unlock()
			return true
		},
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = runOperationLineageReap(opA, instID, ops)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("deadlock detected in atomic lineageRegistry + activeOps revalidation")
	}
	select {
	case <-bClaimed:
	case <-time.After(2 * time.Second):
		t.Fatal("op-B recordBatch did not complete after revalidation released store.mu")
	}

	if tornObserved.Load() {
		t.Fatal("torn snapshot detected: op-B recordBatch completed while activeOps ran outside store.mu")
	}
	sigMu.Lock()
	defer sigMu.Unlock()
	if signaledPIDs[601] == 0 {
		t.Fatalf("expected op-A PID 601 to be signaled, signaled=%+v", signaledPIDs)
	}
	if signaledPIDs[610] != 0 {
		t.Fatalf("PID 610 claimed by newly active %s must receive 0 signals, signaled=%+v", opB, signaledPIDs)
	}
}

func TestOwnershipGuardAtomicRegistryActiveOpsInterleaving(t *testing.T) {
	const (
		selfPID  = 500
		instID   = "daemon-500-guard-atomic"
		opA      = "op-A-expired"
		opB      = "op-B-active"
		sharedPG = 601
		tokenA   = "tok-601"
		tokenB   = "tok-610"
	)

	var activeMu sync.Mutex
	activeSet := map[string]bool{}
	readActiveOps := func() map[string]bool {
		activeMu.Lock()
		defer activeMu.Unlock()
		out := make(map[string]bool, len(activeSet))
		for k, v := range activeSet {
			out[k] = v
		}
		return out
	}

	store := &lineageRegistryStore{
		dir:         t.TempDir(),
		entries:     make(map[string]lineageRegistryEntry),
		probeFn:     func(int, string) ProcessProbeStatus { return ProbeAlive },
		activeOpsFn: readActiveOps,
	}
	store.recordBatch([]lineageRegistryEntry{
		{PID: 610, StartToken: tokenB, OperationID: opA, DaemonInstance: instID, DaemonPID: selfPID},
	})

	daemonPIDStr := strconv.Itoa(selfPID)
	procs := map[int]lineageProcessInfo{
		selfPID: {PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "tok-d", Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
		601: {
			PID: 601, PPID: selfPID, PGID: sharedPG, StartToken: tokenA, Name: "worker-a",
			Env: map[string]string{
				EnvManaged:        "1",
				EnvDaemonInstance: instID,
				EnvDaemonPID:      daemonPIDStr,
				EnvOperationID:    opA,
			},
		},
		610: {PID: 610, PPID: 601, PGID: sharedPG, StartToken: tokenB, Name: "sleep"},
	}

	var activeCalls atomic.Int32
	bAttemptStarted := make(chan struct{})
	bClaimed := make(chan struct{})
	var tornObserved atomic.Bool
	groupKills := 0
	signaled := map[int]int{}

	ops := groupSignalOps{
		selfPID: selfPID,
		snapshotStatus: func() (lineageSnapshotResult, error) {
			out := make([]lineageProcessInfo, 0, len(procs))
			for _, p := range procs {
				out = append(out, p)
			}
			// Mark incomplete so signalOwnedGroupWith uses per-PID revalidation
			// where makeOwnedPIDRevalidator runs the atomic check.
			return lineageSnapshotResult{processes: out, incomplete: true}, nil
		},
		inspectPID: func(pid int) (lineageProcessInfo, bool) {
			p, ok := procs[pid]
			return p, ok
		},
		probe: func(pid int, startToken string) ProcessProbeStatus {
			if p, ok := procs[pid]; ok && p.StartToken == startToken {
				return ProbeAlive
			}
			return ProbeExited
		},
		snapshotRegistryWith: store.snapshotWith,
		activeOps: func() map[string]bool {
			if activeCalls.Add(1) == 1 {
				activeMu.Lock()
				activeSet[opB] = true
				activeMu.Unlock()
				go func() {
					close(bAttemptStarted)
					store.recordBatch([]lineageRegistryEntry{
						{PID: 610, StartToken: tokenB, OperationID: opB, DaemonInstance: instID, DaemonPID: selfPID},
					})
					close(bClaimed)
				}()
				<-bAttemptStarted
				select {
				case <-bClaimed:
					tornObserved.Store(true)
				case <-time.After(25 * time.Millisecond):
				}
			}
			return readActiveOps()
		},
		isProtectedResident: func(int, string, []int) bool { return false },
		liveResidentPIDs:    func() []int { return nil },
		killGroup: func(int, syscall.Signal) error {
			groupKills++
			return nil
		},
		signalProc: func(pid int, _ string, _ syscall.Signal, revalidate func() bool) bool {
			if pid == 610 {
				<-bClaimed
			}
			if revalidate == nil || !revalidate() {
				return false
			}
			signaled[pid]++
			return true
		},
	}

	tags := LineageTags{DaemonInstance: instID, DaemonPID: selfPID, OperationID: opA}
	if err := signalOwnedGroupWith(sharedPG, syscall.SIGTERM, 601, tokenA, true, tags, ops); err != nil {
		t.Fatalf("signalOwnedGroupWith: %v", err)
	}
	<-bClaimed

	if tornObserved.Load() {
		t.Fatal("torn snapshot detected in ownership guard: op-B recordBatch ran during activeOps")
	}
	if groupKills != 0 {
		t.Fatalf("expected 0 group kills, got %d", groupKills)
	}
	if signaled[601] != 1 {
		t.Fatalf("expected op-A root 601 signaled once, got %+v", signaled)
	}
	if signaled[610] != 0 {
		t.Fatalf("PID 610 re-registered under active op-B must receive 0 signals, got %+v", signaled)
	}
}

func TestOwnershipSignalIncompleteScanAndFailedInspectForbidWholeGroupSignal(t *testing.T) {
	const (
		selfPID  = 500
		instID   = "daemon-500-incomplete"
		opA      = "op-A"
		opB      = "op-B"
		sharedPG = 601
	)
	daemonPIDStr := strconv.Itoa(selfPID)
	procDaemon := lineageProcessInfo{PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "tok-d", Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"}
	procA := lineageProcessInfo{
		PID: 601, PPID: selfPID, PGID: sharedPG, StartToken: "tok-601", Name: "worker-a",
		Env: map[string]string{
			EnvManaged:        "1",
			EnvDaemonInstance: instID,
			EnvDaemonPID:      daemonPIDStr,
			EnvOperationID:    opA,
		},
	}
	tagsA := LineageTags{DaemonInstance: instID, DaemonPID: selfPID, OperationID: opA}

	t.Run("incomplete_scan_omitting_active_opB_forbids_pgid_kill", func(t *testing.T) {
		groupKills := 0
		signaled := map[int]int{}
		ops := groupSignalOps{
			selfPID: selfPID,
			snapshotStatus: func() (lineageSnapshotResult, error) {
				// Active op-B processes 610/611 in PGID 601 were silently dropped
				// from the enumeration; incomplete=true MUST forbid -601.
				return lineageSnapshotResult{
					processes:  []lineageProcessInfo{procDaemon, procA},
					incomplete: true,
				}, nil
			},
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				if pid == 601 {
					return procA, true
				}
				if pid == selfPID {
					return procDaemon, true
				}
				return lineageProcessInfo{}, false
			},
			probe: func(int, string) ProcessProbeStatus { return ProbeUnknown },
			registry: func() []TrackedLineageEntry {
				return []TrackedLineageEntry{
					{PID: 610, StartToken: "tok-610", OperationID: opB, DaemonInstance: instID, DaemonPID: selfPID},
				}
			},
			activeOps:           func() map[string]bool { return map[string]bool{opB: true} },
			isProtectedResident: func(int, string, []int) bool { return false },
			liveResidentPIDs:    func() []int { return nil },
			killGroup: func(int, syscall.Signal) error {
				groupKills++
				return nil
			},
			signalProc: func(pid int, _ string, _ syscall.Signal, revalidate func() bool) bool {
				if revalidate == nil || !revalidate() {
					return false
				}
				signaled[pid]++
				return true
			},
		}
		if err := signalOwnedGroupWith(sharedPG, syscall.SIGTERM, 601, "tok-601", true, tagsA, ops); err != nil {
			t.Fatalf("signalOwnedGroupWith: %v", err)
		}
		if groupKills != 0 {
			t.Fatalf("incomplete enumeration MUST NEVER call kill(-%d), got %d", sharedPG, groupKills)
		}
		if signaled[601] != 1 {
			t.Fatalf("expected per-PID fallback to signal op-A root 601 once, got %+v", signaled)
		}
	})

	t.Run("missing_active_opB_with_failed_inspect_and_unknown_probe_forbids_pgid_kill", func(t *testing.T) {
		groupKills := 0
		signaled := map[int]int{}
		ops := groupSignalOps{
			selfPID: selfPID,
			snapshotStatus: func() (lineageSnapshotResult, error) {
				// Even if scan reported complete, active op-B 610 is in registry
				// and missing from snapshot; inspectPID(610) fails AND probe(610)
				// returns ProbeUnknown -> MUST fail closed and forbid -601.
				return lineageSnapshotResult{
					processes:  []lineageProcessInfo{procDaemon, procA},
					incomplete: false,
				}, nil
			},
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				if pid == 601 {
					return procA, true
				}
				if pid == selfPID {
					return procDaemon, true
				}
				return lineageProcessInfo{}, false
			},
			probe: func(pid int, _ string) ProcessProbeStatus {
				if pid == 610 {
					return ProbeUnknown
				}
				return ProbeExited
			},
			registry: func() []TrackedLineageEntry {
				return []TrackedLineageEntry{
					{PID: 610, StartToken: "tok-610", OperationID: opB, DaemonInstance: instID, DaemonPID: selfPID},
				}
			},
			activeOps:           func() map[string]bool { return map[string]bool{opB: true} },
			isProtectedResident: func(int, string, []int) bool { return false },
			liveResidentPIDs:    func() []int { return nil },
			killGroup: func(int, syscall.Signal) error {
				groupKills++
				return nil
			},
			signalProc: func(pid int, _ string, _ syscall.Signal, revalidate func() bool) bool {
				if revalidate == nil || !revalidate() {
					return false
				}
				signaled[pid]++
				return true
			},
		}
		if err := signalOwnedGroupWith(sharedPG, syscall.SIGTERM, 601, "tok-601", true, tagsA, ops); err != nil {
			t.Fatalf("signalOwnedGroupWith: %v", err)
		}
		if groupKills != 0 {
			t.Fatalf("failed inspectPID + ProbeUnknown for active op-B MUST forbid kill(-%d), got %d", sharedPG, groupKills)
		}
		if signaled[601] != 1 {
			t.Fatalf("expected per-PID fallback to signal op-A root 601 once, got %+v", signaled)
		}
	})

	t.Run("missing_live_resident_with_failed_inspect_forbids_pgid_kill", func(t *testing.T) {
		groupKills := 0
		signaled := map[int]int{}
		ops := groupSignalOps{
			selfPID: selfPID,
			snapshotStatus: func() (lineageSnapshotResult, error) {
				return lineageSnapshotResult{
					processes:  []lineageProcessInfo{procDaemon, procA},
					incomplete: false,
				}, nil
			},
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				if pid == 601 {
					return procA, true
				}
				if pid == selfPID {
					return procDaemon, true
				}
				return lineageProcessInfo{}, false
			},
			probe:               func(int, string) ProcessProbeStatus { return ProbeExited },
			registry:            func() []TrackedLineageEntry { return nil },
			activeOps:           func() map[string]bool { return nil },
			isProtectedResident: func(pid int, _ string, _ []int) bool { return pid == 700 },
			liveResidentPIDs:    func() []int { return []int{700} },
			killGroup: func(int, syscall.Signal) error {
				groupKills++
				return nil
			},
			signalProc: func(pid int, _ string, _ syscall.Signal, revalidate func() bool) bool {
				if revalidate == nil || !revalidate() {
					return false
				}
				signaled[pid]++
				return true
			},
		}
		if err := signalOwnedGroupWith(sharedPG, syscall.SIGTERM, 601, "tok-601", true, tagsA, ops); err != nil {
			t.Fatalf("signalOwnedGroupWith: %v", err)
		}
		if groupKills != 0 {
			t.Fatalf("uninspected live resident candidate MUST forbid kill(-%d), got %d", sharedPG, groupKills)
		}
		if signaled[601] != 1 {
			t.Fatalf("expected per-PID fallback to signal op-A root 601 once, got %+v", signaled)
		}
	})
}

func TestOwnershipSignalReusedRootPIDNeverKillsNewResidentOrSkipsChecks(t *testing.T) {
	const (
		selfPID       = 500
		instID        = "daemon-500-root-reuse"
		opA           = "op-A-ended"
		reusedRootPID = 601
		oldRootToken  = "tok-old-601"
		newResToken   = "tok-new-resident-601"
	)

	procDaemon := lineageProcessInfo{PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "tok-d", Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"}
	// Untagged idle resident that reused PID 601 after the original root exited.
	reusedResidentSamePG := lineageProcessInfo{
		PID:        reusedRootPID,
		PPID:       selfPID,
		PGID:       reusedRootPID,
		StartToken: newResToken,
		Name:       "claude",
	}
	reusedResidentOtherPG := lineageProcessInfo{
		PID:        reusedRootPID,
		PPID:       selfPID,
		PGID:       999,
		StartToken: newResToken,
		Name:       "claude",
	}

	t.Run("snapshot_error_with_reused_root_pid_never_signals_new_resident", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			proc lineageProcessInfo
		}{
			{name: "same_pgid", proc: reusedResidentSamePG},
			{name: "other_pgid", proc: reusedResidentOtherPG},
		} {
			t.Run(tc.name, func(t *testing.T) {
				groupKills := 0
				signaled := map[int]int{}

				groupSignalOpsMu.Lock()
				prevOverride := groupSignalOpsOverride
				groupSignalOpsOverride = func() groupSignalOps {
					return groupSignalOps{
						selfPID: selfPID,
						snapshotStatus: func() (lineageSnapshotResult, error) {
							return lineageSnapshotResult{incomplete: true}, errors.New("sysctl failed")
						},
						inspectPID: func(pid int) (lineageProcessInfo, bool) {
							if pid == reusedRootPID {
								return tc.proc, true
							}
							if pid == selfPID {
								return procDaemon, true
							}
							return lineageProcessInfo{}, false
						},
						registry: func() []TrackedLineageEntry {
							return []TrackedLineageEntry{
								{PID: reusedRootPID, StartToken: oldRootToken, OperationID: opA, DaemonInstance: instID, DaemonPID: selfPID},
							}
						},
						activeOps:           func() map[string]bool { return nil },
						isProtectedResident: func(pid int, _ string, _ []int) bool { return pid == reusedRootPID },
						liveResidentPIDs:    func() []int { return []int{reusedRootPID} },
						killGroup: func(int, syscall.Signal) error {
							groupKills++
							return nil
						},
						signalProc: func(pid int, _ string, _ syscall.Signal, revalidate func() bool) bool {
							if revalidate == nil || !revalidate() {
								return false
							}
							signaled[pid]++
							return true
						},
					}
				}
				groupSignalOpsMu.Unlock()
				t.Cleanup(func() {
					groupSignalOpsMu.Lock()
					groupSignalOpsOverride = prevOverride
					groupSignalOpsMu.Unlock()
				})

				cmd := exec.Command("true")
				lease := &ownership{
					resource:         platformResource{group: reusedRootPID},
					started:          true,
					lineageTracked:   true,
					lineageRootPID:   reusedRootPID,
					lineageRootToken: oldRootToken,
					lineageTags:      LineageTags{DaemonInstance: instID, DaemonPID: selfPID, OperationID: opA},
				}
				launches.Store(cmd, lease)
				t.Cleanup(func() { launches.Delete(cmd) })

				if err := Signal(cmd, syscall.SIGTERM); err != nil {
					t.Fatalf("Signal(SIGTERM): %v", err)
				}
				if err := Signal(cmd, syscall.SIGKILL); err != nil {
					t.Fatalf("Signal(SIGKILL): %v", err)
				}
				if groupKills != 0 {
					t.Fatalf("expected 0 group kills on snapshot failure, got %d", groupKills)
				}
				if signaled[reusedRootPID] != 0 {
					t.Fatalf("reused rootPID %d (new StartToken %q != pinned %q) MUST receive 0 signals, got %+v",
						reusedRootPID, newResToken, oldRootToken, signaled)
				}
			})
		}
	})

	t.Run("missing_root_token_or_root_exited_vetoes_reused_root_in_snapshot_and_fallback", func(t *testing.T) {
		for _, tc := range []struct {
			name       string
			rootToken  string
			rootExited bool
		}{
			{name: "empty_root_token", rootToken: "", rootExited: false},
			{name: "root_exited_after_wait", rootToken: oldRootToken, rootExited: true},
		} {
			t.Run(tc.name, func(t *testing.T) {
				groupKills := 0
				signaled := map[int]int{}
				effectiveToken := tc.rootToken
				if tc.rootExited {
					effectiveToken = ""
				}
				ops := groupSignalOps{
					selfPID: selfPID,
					snapshotStatus: func() (lineageSnapshotResult, error) {
						return lineageSnapshotResult{
							processes: []lineageProcessInfo{procDaemon, reusedResidentSamePG},
						}, nil
					},
					inspectPID: func(pid int) (lineageProcessInfo, bool) {
						if pid == reusedRootPID {
							return reusedResidentSamePG, true
						}
						if pid == selfPID {
							return procDaemon, true
						}
						return lineageProcessInfo{}, false
					},
					registry:            func() []TrackedLineageEntry { return nil },
					activeOps:           func() map[string]bool { return nil },
					isProtectedResident: func(pid int, _ string, _ []int) bool { return pid == reusedRootPID },
					liveResidentPIDs:    func() []int { return []int{reusedRootPID} },
					killGroup: func(int, syscall.Signal) error {
						groupKills++
						return nil
					},
					signalProc: func(pid int, _ string, _ syscall.Signal, revalidate func() bool) bool {
						if revalidate == nil || !revalidate() {
							return false
						}
						signaled[pid]++
						return true
					},
				}
				if err := signalOwnedGroupWith(reusedRootPID, syscall.SIGKILL, reusedRootPID, effectiveToken, false, LineageTags{}, ops); err != nil {
					t.Fatalf("signalOwnedGroupWith: %v", err)
				}
				if groupKills != 0 || signaled[reusedRootPID] != 0 {
					t.Fatalf("missing/exited root MUST veto reused PID %d: groupKills=%d signaled=%+v", reusedRootPID, groupKills, signaled)
				}
			})
		}
	})

	t.Run("verified_root_resident_self_stop_succeeds_even_on_snapshot_error", func(t *testing.T) {
		const resPID = 701
		const resToken = "tok-res-701"
		resProc := lineageProcessInfo{PID: resPID, PPID: selfPID, PGID: resPID, StartToken: resToken, Name: "claude"}
		signaled := map[int]int{}
		ops := groupSignalOps{
			selfPID: selfPID,
			snapshotStatus: func() (lineageSnapshotResult, error) {
				return lineageSnapshotResult{incomplete: true}, errors.New("sysctl failed")
			},
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				if pid == resPID {
					return resProc, true
				}
				if pid == selfPID {
					return procDaemon, true
				}
				return lineageProcessInfo{}, false
			},
			registry:            func() []TrackedLineageEntry { return nil },
			activeOps:           func() map[string]bool { return nil },
			isProtectedResident: func(pid int, _ string, _ []int) bool { return pid == resPID },
			liveResidentPIDs:    func() []int { return []int{resPID} },
			signalProc: func(pid int, _ string, _ syscall.Signal, revalidate func() bool) bool {
				if revalidate == nil || !revalidate() {
					return false
				}
				signaled[pid]++
				return true
			},
		}
		if err := signalOwnedGroupWith(resPID, syscall.SIGTERM, resPID, resToken, false, LineageTags{}, ops); err != nil {
			t.Fatalf("verified resident self-stop failed: %v", err)
		}
		if signaled[resPID] != 1 {
			t.Fatalf("expected verified resident %d to self-stop once, got %+v", resPID, signaled)
		}
	})
}
