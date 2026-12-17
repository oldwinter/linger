//go:build darwin || linux

package process

import (
	"os/exec"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// TestOwnershipGuardCompleteScanPostUnlockActiveBClaimForbidsGroupAndPIDKill
// reproduces Codex Round-8 P1 #1: even when snapshotStatus reports
// incomplete=false and op-B finishes re-registering (610, tokenB) AFTER the
// pre-check lock release (observed in liveResidentPIDs), signalOwnedGroupWith
// MUST re-verify inside lineageRegistry.mu atomically with killGroup(-pgid),
// veto -601, and send zero signals to PID 610.
func TestOwnershipGuardCompleteScanPostUnlockActiveBClaimForbidsGroupAndPIDKill(t *testing.T) {
	const (
		selfPID  = 500
		instID   = "daemon-500-r8-atomic-group"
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
	var groupKills atomic.Int32
	signaled := map[int]int{}
	var sigMu sync.Mutex

	ops := groupSignalOps{
		selfPID: selfPID,
		snapshotStatus: func() (lineageSnapshotResult, error) {
			out := make([]lineageProcessInfo, 0, len(procs))
			for _, p := range procs {
				out = append(out, p)
			}
			// Exact Codex R8 setup: complete scan (incomplete=false).
			return lineageSnapshotResult{processes: out, incomplete: false}, nil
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
			}
			return readActiveOps()
		},
		isProtectedResident: func(int, string, []int) bool { return false },
		liveResidentPIDs: func() []int {
			// Exact Codex R8 interleaving: wait until op-B finishes re-registering
			// (610, tokenB) after Phase 1 unlocked store.mu, then return nil.
			<-bClaimed
			return nil
		},
		killGroup: func(int, syscall.Signal) error {
			groupKills.Add(1)
			return nil
		},
		killPID: func(pid int, _ syscall.Signal) error {
			sigMu.Lock()
			signaled[pid]++
			sigMu.Unlock()
			return nil
		},
	}

	tags := LineageTags{DaemonInstance: instID, DaemonPID: selfPID, OperationID: opA}
	if err := signalOwnedGroupWith(sharedPG, syscall.SIGTERM, 601, tokenA, true, tags, ops); err != nil {
		t.Fatalf("signalOwnedGroupWith: %v", err)
	}
	<-bClaimed

	if got := groupKills.Load(); got != 0 {
		t.Fatalf("stale pre-unlock snapshot MUST NEVER call killGroup(-%d), got %d", sharedPG, got)
	}
	sigMu.Lock()
	defer sigMu.Unlock()
	if signaled[601] != 1 {
		t.Fatalf("expected op-A root 601 signaled once per-PID, got %+v", signaled)
	}
	if signaled[610] != 0 {
		t.Fatalf("PID 610 claimed by active %s must receive 0 signals, got %+v", opB, signaled)
	}
}

// TestOwnershipGuardKillGroupAndKillPIDHoldRegistryLockAtomically verifies the
// mutual exclusion invariant: while killGroup(-pgid) or per-PID killPID(pid)
// runs, lineageRegistry.mu is held so concurrent recordBatch writes serialize
// behind signal delivery and cannot interleave between check and kill.
func TestOwnershipGuardKillGroupAndKillPIDHoldRegistryLockAtomically(t *testing.T) {
	const (
		selfPID = 500
		instID  = "daemon-500-r8-mutex-proof"
		opA     = "op-A"
		opB     = "op-B"
		tokenA  = "tok-601"
	)
	daemonPIDStr := strconv.Itoa(selfPID)
	procs := map[int]lineageProcessInfo{
		selfPID: {PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "tok-d", Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
		601: {
			PID: 601, PPID: selfPID, PGID: 601, StartToken: tokenA, Name: "worker-a",
			Env: map[string]string{
				EnvManaged:        "1",
				EnvDaemonInstance: instID,
				EnvDaemonPID:      daemonPIDStr,
				EnvOperationID:    opA,
			},
		},
	}
	tagsA := LineageTags{DaemonInstance: instID, DaemonPID: selfPID, OperationID: opA}

	t.Run("killGroup_holds_registry_mu", func(t *testing.T) {
		store := &lineageRegistryStore{
			dir:     t.TempDir(),
			entries: make(map[string]lineageRegistryEntry),
			probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
		}
		var racedDuringKill atomic.Bool
		var groupKills atomic.Int32
		writeDone := make(chan struct{})
		ops := groupSignalOps{
			selfPID: selfPID,
			snapshotStatus: func() (lineageSnapshotResult, error) {
				return lineageSnapshotResult{processes: []lineageProcessInfo{procs[selfPID], procs[601]}}, nil
			},
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				p, ok := procs[pid]
				return p, ok
			},
			snapshotRegistryWith: store.snapshotWith,
			activeOps:            func() map[string]bool { return nil },
			isProtectedResident:  func(int, string, []int) bool { return false },
			liveResidentPIDs:     func() []int { return nil },
			killGroup: func(int, syscall.Signal) error {
				groupKills.Add(1)
				started := make(chan struct{})
				go func() {
					close(started)
					store.recordBatch([]lineageRegistryEntry{
						{PID: 610, StartToken: "tok-610", OperationID: opB, DaemonInstance: instID, DaemonPID: selfPID},
					})
					close(writeDone)
				}()
				<-started
				select {
				case <-writeDone:
					racedDuringKill.Store(true)
				case <-time.After(20 * time.Millisecond):
				}
				return nil
			},
		}
		if err := signalOwnedGroupWith(601, syscall.SIGTERM, 601, tokenA, true, tagsA, ops); err != nil {
			t.Fatalf("signalOwnedGroupWith: %v", err)
		}
		<-writeDone
		if groupKills.Load() != 1 {
			t.Fatalf("expected 1 killGroup call, got %d", groupKills.Load())
		}
		if racedDuringKill.Load() {
			t.Fatal("recordBatch completed during killGroup: lineageRegistry.mu was NOT held across check+killGroup")
		}
	})

	t.Run("killPID_holds_registry_mu", func(t *testing.T) {
		store := &lineageRegistryStore{
			dir:     t.TempDir(),
			entries: make(map[string]lineageRegistryEntry),
			probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
		}
		var racedDuringKill atomic.Bool
		var pidKills atomic.Int32
		writeDone := make(chan struct{})
		ops := groupSignalOps{
			selfPID: selfPID,
			snapshotStatus: func() (lineageSnapshotResult, error) {
				return lineageSnapshotResult{
					processes:  []lineageProcessInfo{procs[selfPID], procs[601]},
					incomplete: true,
				}, nil
			},
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				p, ok := procs[pid]
				return p, ok
			},
			snapshotRegistryWith: store.snapshotWith,
			activeOps:            func() map[string]bool { return nil },
			isProtectedResident:  func(int, string, []int) bool { return false },
			liveResidentPIDs:     func() []int { return nil },
			killPID: func(int, syscall.Signal) error {
				pidKills.Add(1)
				started := make(chan struct{})
				go func() {
					close(started)
					store.recordBatch([]lineageRegistryEntry{
						{PID: 610, StartToken: "tok-610", OperationID: opB, DaemonInstance: instID, DaemonPID: selfPID},
					})
					close(writeDone)
				}()
				<-started
				select {
				case <-writeDone:
					racedDuringKill.Store(true)
				case <-time.After(20 * time.Millisecond):
				}
				return nil
			},
		}
		if err := signalOwnedGroupWith(601, syscall.SIGTERM, 601, tokenA, true, tagsA, ops); err != nil {
			t.Fatalf("signalOwnedGroupWith: %v", err)
		}
		<-writeDone
		if pidKills.Load() != 1 {
			t.Fatalf("expected 1 killPID call, got %d", pidKills.Load())
		}
		if racedDuringKill.Load() {
			t.Fatal("recordBatch completed during killPID: lineageRegistry.mu was NOT held across check+killPID")
		}
	})
}

// TestOwnershipGuardEnvReadFailureUnknownIdentityForbidsGroupAndPIDSignal
// reproduces Codex Round-8/Round-9 P1 #2: an unregistered same-PGID child (610,
// PPID=PGID=601) whose environment could not be read (EnvReadFailed=true) MUST
// NOT be pre-registered into op-A by Signal's descendant snapshot, and MUST be
// treated as unknown identity by ownership_guard_unix.go—forbidding BOTH
// whole-group -601 signaling (complete scan) and per-PID signaling of 610
// (incomplete scan).
func TestOwnershipGuardEnvReadFailureUnknownIdentityForbidsGroupAndPIDSignal(t *testing.T) {
	const (
		selfPID  = 500
		instID   = "daemon-500-r8-env-unknown"
		opA      = "op-A"
		sharedPG = 601
		tokenA   = "tok-601"
		tokenB   = "tok-610"
	)
	daemonPIDStr := strconv.Itoa(selfPID)
	procDaemon := lineageProcessInfo{PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "tok-d", Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"}
	procA := lineageProcessInfo{
		PID: 601, PPID: selfPID, PGID: sharedPG, StartToken: tokenA, Name: "worker-a",
		Env: map[string]string{
			EnvManaged:        "1",
			EnvDaemonInstance: instID,
			EnvDaemonPID:      daemonPIDStr,
			EnvOperationID:    opA,
		},
	}
	// Unregistered process in PGID 601 with PPID=601 whose environ/procargs2 read failed.
	procBEnvFailed := lineageProcessInfo{
		PID:           610,
		PPID:          601,
		PGID:          sharedPG,
		StartToken:    tokenB,
		Name:          "worker-b",
		EnvReadFailed: true,
	}
	tagsA := LineageTags{DaemonInstance: instID, DaemonPID: selfPID, OperationID: opA}

	for _, tc := range []struct {
		name       string
		tracked    bool
		incomplete bool
		inspect610 bool
	}{
		{name: "tracked_complete_scan_inspect_fails", tracked: true, incomplete: false, inspect610: false},
		{name: "tracked_incomplete_scan_inspect_returns_env_failed", tracked: true, incomplete: true, inspect610: true},
		{name: "untracked_complete_scan_inspect_returns_env_failed", tracked: false, incomplete: false, inspect610: true},
		{name: "untracked_incomplete_scan_inspect_returns_env_failed", tracked: false, incomplete: true, inspect610: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := &lineageRegistryStore{
				dir:     t.TempDir(),
				entries: make(map[string]lineageRegistryEntry),
				probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
			}
			// Run the real Signal() pre-snapshot registration chain first.
			if tc.tracked {
				snapshotLineageDescendantsFromSnapshot(
					601,
					tokenA,
					tagsA,
					selfPID,
					[]lineageProcessInfo{procDaemon, procA, procBEnvFailed},
					store,
				)
				for _, entry := range store.snapshotEntries() {
					if entry.PID == 610 {
						t.Fatalf("EnvReadFailed child 610 MUST NEVER be pre-registered under %s via PPID/PGID, got %+v", opA, entry)
					}
				}
			}

			groupKills := 0
			signaled := map[int]int{}
			ops := groupSignalOps{
				selfPID: selfPID,
				snapshotStatus: func() (lineageSnapshotResult, error) {
					return lineageSnapshotResult{
						processes:  []lineageProcessInfo{procDaemon, procA, procBEnvFailed},
						incomplete: tc.incomplete,
					}, nil
				},
				inspectPID: func(pid int) (lineageProcessInfo, bool) {
					switch pid {
					case selfPID:
						return procDaemon, true
					case 601:
						return procA, true
					case 610:
						if tc.inspect610 {
							return procBEnvFailed, true
						}
						return lineageProcessInfo{}, false
					default:
						return lineageProcessInfo{}, false
					}
				},
				probe:                func(int, string) ProcessProbeStatus { return ProbeAlive },
				snapshotRegistryWith: store.snapshotWith,
				activeOps:            func() map[string]bool { return nil },
				isProtectedResident:  func(int, string, []int) bool { return false },
				liveResidentPIDs:     func() []int { return nil },
				killGroup: func(int, syscall.Signal) error {
					groupKills++
					return nil
				},
				killPID: func(pid int, _ syscall.Signal) error {
					signaled[pid]++
					return nil
				},
			}

			tags := LineageTags{}
			if tc.tracked {
				tags = tagsA
			}
			if err := signalOwnedGroupWith(sharedPG, syscall.SIGTERM, 601, tokenA, tc.tracked, tags, ops); err != nil {
				t.Fatalf("signalOwnedGroupWith: %v", err)
			}
			if groupKills != 0 {
				t.Fatalf("unreadable-env process 610 MUST forbid killGroup(-%d), got %d", sharedPG, groupKills)
			}
			if signaled[610] != 0 {
				t.Fatalf("unreadable-env unregistered process 610 MUST receive 0 signals, got %+v", signaled)
			}
			if signaled[601] != 1 {
				t.Fatalf("expected verified op-A root 601 to be signaled once per-PID, got %+v", signaled)
			}
		})
	}
}

// TestOwnershipGuardReusedRootChildNeverRegisteredOrSignaled reproduces Codex
// Round-8 P1 #2 (Part 2): after rootPID 601 exits (and Wait invalidates
// rootExited) or is reused by an untagged non-resident new process that spawns
// same-PGID child 611, NEITHER 601 NOR 611 may be registered into op-A's
// lineage registry or signaled, while previously birth-verified op-A orphans
// remain cleanable.
func TestOwnershipGuardReusedRootChildNeverRegisteredOrSignaled(t *testing.T) {
	const (
		selfPID       = 500
		instID        = "daemon-500-r8-reused-root"
		opA           = "op-A-ended"
		reusedRootPID = 601
		oldRootToken  = "tok-old-601"
		newRootToken  = "tok-new-601"
		childToken    = "tok-child-611"
		orphanPID     = 620
		orphanToken   = "tok-orphan-620"
	)

	procDaemon := lineageProcessInfo{PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "tok-d", Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"}
	reusedRoot := lineageProcessInfo{PID: reusedRootPID, PPID: 1, PGID: reusedRootPID, StartToken: newRootToken, Name: "unrelated-proc"}
	reusedChild := lineageProcessInfo{PID: 611, PPID: reusedRootPID, PGID: reusedRootPID, StartToken: childToken, Name: "unrelated-child"}
	prevOrphan := lineageProcessInfo{PID: orphanPID, PPID: 1, PGID: reusedRootPID, StartToken: orphanToken, Name: "sleep", EnvReadFailed: true}

	t.Run("snapshot_descendants_never_registers_reused_root_or_child_611", func(t *testing.T) {
		for _, tc := range []struct {
			name      string
			rootToken string
		}{
			{name: "mismatched_birth_token", rootToken: oldRootToken},
			{name: "empty_token_after_wait", rootToken: ""},
		} {
			t.Run(tc.name, func(t *testing.T) {
				store := &lineageRegistryStore{
					dir:     t.TempDir(),
					entries: make(map[string]lineageRegistryEntry),
					probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
				}
				snapshotLineageDescendantsFromSnapshot(
					reusedRootPID,
					tc.rootToken,
					LineageTags{DaemonInstance: instID, DaemonPID: selfPID, OperationID: opA},
					selfPID,
					[]lineageProcessInfo{procDaemon, reusedRoot, reusedChild},
					store,
				)
				for _, entry := range store.snapshotEntries() {
					if entry.PID == reusedRootPID || entry.PID == 611 {
						t.Fatalf("reused root %d or its child 611 MUST NEVER be registered under %s, got %+v",
							reusedRootPID, opA, entry)
					}
				}
			})
		}
	})

	t.Run("ownership_guard_never_signals_reused_root_601_or_child_611", func(t *testing.T) {
		for _, tc := range []struct {
			name      string
			rootToken string
			tracked   bool
		}{
			{name: "tracked_mismatched_token", rootToken: oldRootToken, tracked: true},
			{name: "tracked_root_exited_empty_token", rootToken: "", tracked: true},
			{name: "untracked_mismatched_token", rootToken: oldRootToken, tracked: false},
			{name: "untracked_root_exited_empty_token", rootToken: "", tracked: false},
		} {
			t.Run(tc.name, func(t *testing.T) {
				procs := map[int]lineageProcessInfo{
					selfPID:       procDaemon,
					reusedRootPID: reusedRoot,
					611:           reusedChild,
					orphanPID:     prevOrphan,
				}
				var groupKills int
				signaled := map[int]int{}
				ops := groupSignalOps{
					selfPID: selfPID,
					snapshotStatus: func() (lineageSnapshotResult, error) {
						return lineageSnapshotResult{
							processes: []lineageProcessInfo{procDaemon, reusedRoot, reusedChild, prevOrphan},
						}, nil
					},
					inspectPID: func(pid int) (lineageProcessInfo, bool) {
						p, ok := procs[pid]
						return p, ok
					},
					probe: func(int, string) ProcessProbeStatus { return ProbeAlive },
					registry: func() []TrackedLineageEntry {
						return []TrackedLineageEntry{
							{PID: orphanPID, StartToken: orphanToken, OperationID: opA, DaemonInstance: instID, DaemonPID: selfPID},
						}
					},
					activeOps:           func() map[string]bool { return nil },
					isProtectedResident: func(int, string, []int) bool { return false },
					liveResidentPIDs:    func() []int { return nil },
					killGroup: func(int, syscall.Signal) error {
						groupKills++
						return nil
					},
					killPID: func(pid int, _ syscall.Signal) error {
						signaled[pid]++
						return nil
					},
				}
				tags := LineageTags{}
				if tc.tracked {
					tags = LineageTags{DaemonInstance: instID, DaemonPID: selfPID, OperationID: opA}
				}
				if err := signalOwnedGroupWith(reusedRootPID, syscall.SIGKILL, reusedRootPID, tc.rootToken, tc.tracked, tags, ops); err != nil {
					t.Fatalf("signalOwnedGroupWith: %v", err)
				}
				if groupKills != 0 {
					t.Fatalf("reused root 601 + child 611 MUST forbid killGroup(-%d), got %d", reusedRootPID, groupKills)
				}
				if signaled[reusedRootPID] != 0 || signaled[611] != 0 {
					t.Fatalf("reused root 601 and child 611 MUST receive 0 signals, got %+v", signaled)
				}
				if tc.tracked && signaled[orphanPID] != 1 {
					t.Fatalf("previously birth-registered op-A orphan %d should still be cleaned up once, got %+v", orphanPID, signaled)
				}
			})
		}
	})

	t.Run("process_Wait_marks_rootExited_immediately", func(t *testing.T) {
		cmd := exec.Command("true")
		if err := Start(cmd); err != nil {
			t.Fatalf("Start: %v", err)
		}
		defer Release(cmd)

		if err := Wait(cmd); err != nil {
			t.Fatalf("Wait: %v", err)
		}
		v, ok := launches.Load(cmd)
		if !ok {
			t.Fatal("expected ownership lease still present before Release")
		}
		lease := v.(*ownership)
		lease.mu.Lock()
		exited := lease.rootExited
		lease.mu.Unlock()
		if !exited {
			t.Fatal("process.Wait(cmd) MUST mark lease.rootExited=true immediately upon return")
		}
	})
}
