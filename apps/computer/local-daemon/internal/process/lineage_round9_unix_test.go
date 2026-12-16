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

// TestLineageReapAtomicCheckAndSignalNoUnlockWindow reproduces Codex Round-9
// P1-1 on the process/lineage_unix.go reaping path: final registry + activeOps
// + resident verification and non-blocking signal delivery execute inside the
// SAME lineageRegistry.mu critical section so op-B cannot activate and reclaim
// an untagged orphan (610, tokenB) between revalidation and kill.
func TestLineageReapAtomicCheckAndSignalNoUnlockWindow(t *testing.T) {
	const (
		selfPID = 500
		instID  = "daemon-500-r9-lineage-atomic"
		opA     = "op-A-ended"
		opB     = "op-B-active"
		tokenB  = "tok-610-r9"
	)

	procDaemon := lineageProcessInfo{
		PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "tok-d",
		Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon",
	}
	procOrphan := lineageProcessInfo{
		PID: 610, PPID: 1, PGID: 601, StartToken: tokenB, Name: "sleep",
	}

	t.Run("killPID_holds_registry_mu_atomically", func(t *testing.T) {
		var activeMu sync.Mutex
		activeSet := map[string]bool{}
		readActive := func() map[string]bool {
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
			activeOpsFn: readActive,
		}
		store.recordBatch([]lineageRegistryEntry{
			{PID: 610, StartToken: tokenB, OperationID: opA, DaemonInstance: instID, DaemonPID: selfPID},
		})

		var racedDuringKill atomic.Bool
		var killCount atomic.Int32
		writeDone := make(chan struct{})
		ops := lineageReapOps{
			selfPID:              selfPID,
			termGrace:            5 * time.Millisecond,
			killGrace:            5 * time.Millisecond,
			snapshot:             func() ([]lineageProcessInfo, error) { return []lineageProcessInfo{procDaemon, procOrphan}, nil },
			snapshotRegistryWith: store.snapshotWith,
			activeOps:            readActive,
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				if pid == selfPID {
					return procDaemon, true
				}
				if pid == 610 {
					return procOrphan, true
				}
				return lineageProcessInfo{}, false
			},
			probe: func(pid int, startToken string) ProcessProbeStatus {
				if pid == 610 && startToken == tokenB && killCount.Load() == 0 {
					return ProbeAlive
				}
				return ProbeExited
			},
			isAlive:             func(pid int, _ map[int]lineageProcessInfo) bool { return pid == selfPID || pid == 610 },
			isProtectedResident: func(int, string, []int) bool { return false },
			killPID: func(pid int, _ syscall.Signal) error {
				if pid != 610 {
					return nil
				}
				if killCount.Add(1) == 1 {
					activeMu.Lock()
					activeSet[opB] = true
					activeMu.Unlock()
					started := make(chan struct{})
					go func() {
						close(started)
						store.recordBatch([]lineageRegistryEntry{
							{PID: 610, StartToken: tokenB, OperationID: opB, DaemonInstance: instID, DaemonPID: selfPID},
						})
						close(writeDone)
					}()
					<-started
					select {
					case <-writeDone:
						racedDuringKill.Store(true)
					case <-time.After(20 * time.Millisecond):
					}
				}
				return nil
			},
		}

		_ = runOperationLineageReap(opA, instID, ops)
		<-writeDone

		if killCount.Load() != 1 {
			t.Fatalf("expected exactly 1 killPID call, got %d", killCount.Load())
		}
		if racedDuringKill.Load() {
			t.Fatal("op-B recordBatch completed during lineage reap killPID: lineageRegistry.mu was NOT held across check+send")
		}
	})

	t.Run("opB_claim_completed_before_lock_vetoes_signal", func(t *testing.T) {
		var activeMu sync.Mutex
		activeSet := map[string]bool{}
		readActive := func() map[string]bool {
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
			activeOpsFn: readActive,
		}
		store.recordBatch([]lineageRegistryEntry{
			{PID: 610, StartToken: tokenB, OperationID: opA, DaemonInstance: instID, DaemonPID: selfPID},
		})

		var claimedOnce sync.Once
		var signaled atomic.Int32
		ops := lineageReapOps{
			selfPID:              selfPID,
			termGrace:            5 * time.Millisecond,
			killGrace:            5 * time.Millisecond,
			snapshot:             func() ([]lineageProcessInfo, error) { return []lineageProcessInfo{procDaemon, procOrphan}, nil },
			snapshotRegistryWith: store.snapshotWith,
			activeOps:            readActive,
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				if pid == 610 {
					// After Round-1 selection but before atomic lock-held check+send,
					// op-B activates and claims (610, tokenB) in the registry.
					claimedOnce.Do(func() {
						activeMu.Lock()
						activeSet[opB] = true
						activeMu.Unlock()
						store.recordBatch([]lineageRegistryEntry{
							{PID: 610, StartToken: tokenB, OperationID: opB, DaemonInstance: instID, DaemonPID: selfPID},
						})
					})
					return procOrphan, true
				}
				if pid == selfPID {
					return procDaemon, true
				}
				return lineageProcessInfo{}, false
			},
			probe:               func(int, string) ProcessProbeStatus { return ProbeAlive },
			isAlive:             func(pid int, _ map[int]lineageProcessInfo) bool { return pid == selfPID || pid == 610 },
			isProtectedResident: func(int, string, []int) bool { return false },
			killPID: func(int, syscall.Signal) error {
				signaled.Add(1)
				return nil
			},
		}

		rep := runOperationLineageReap(opA, instID, ops)
		if signaled.Load() != 0 {
			t.Fatalf("PID 610 reclaimed by active %s must receive 0 signals, got %d (report=%+v)", opB, signaled.Load(), rep)
		}
		if rep.Signaled != 0 || rep.Killed != 0 {
			t.Fatalf("expected 0 signaled/killed after op-B reclaim, got %+v", rep)
		}
	})

	t.Run("concurrent_race_linearizes_reap_and_opB_reclaim", func(t *testing.T) {
		var activeMu sync.Mutex
		activeSet := map[string]bool{}
		readActive := func() map[string]bool {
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
			activeOpsFn: readActive,
		}
		store.recordBatch([]lineageRegistryEntry{
			{PID: 610, StartToken: tokenB, OperationID: opA, DaemonInstance: instID, DaemonPID: selfPID},
		})

		var opBClaimed atomic.Bool
		var signaledAfterClaim atomic.Bool
		var killCount atomic.Int32
		startGate := make(chan struct{})

		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-startGate
			activeMu.Lock()
			activeSet[opB] = true
			activeMu.Unlock()
			store.recordBatch([]lineageRegistryEntry{
				{PID: 610, StartToken: tokenB, OperationID: opB, DaemonInstance: instID, DaemonPID: selfPID},
			})
			opBClaimed.Store(true)
		}()

		ops := lineageReapOps{
			selfPID:              selfPID,
			termGrace:            5 * time.Millisecond,
			killGrace:            5 * time.Millisecond,
			snapshot:             func() ([]lineageProcessInfo, error) { return []lineageProcessInfo{procDaemon, procOrphan}, nil },
			snapshotRegistryWith: store.snapshotWith,
			activeOps:            readActive,
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				if pid == selfPID {
					return procDaemon, true
				}
				if pid == 610 {
					return procOrphan, true
				}
				return lineageProcessInfo{}, false
			},
			probe: func(pid int, startToken string) ProcessProbeStatus {
				if pid == 610 && startToken == tokenB && killCount.Load() == 0 {
					return ProbeAlive
				}
				return ProbeExited
			},
			isAlive:             func(pid int, _ map[int]lineageProcessInfo) bool { return pid == selfPID || pid == 610 },
			isProtectedResident: func(int, string, []int) bool { return false },
			killPID: func(pid int, _ syscall.Signal) error {
				if pid == 610 {
					if opBClaimed.Load() {
						signaledAfterClaim.Store(true)
					}
					killCount.Add(1)
				}
				return nil
			},
		}

		close(startGate)
		_ = runOperationLineageReap(opA, instID, ops)
		wg.Wait()

		if signaledAfterClaim.Load() {
			t.Fatal("lineage reap delivered signal to PID 610 AFTER op-B finished reclaiming it")
		}
	})
}

// TestOwnershipGuardForbidsKillGroupWhenRootExitedOrPGIDEmpty reproduces Codex
// Round-9 P1-3: after Wait() marks rootExited=true (empty pinned rootStartToken)
// and a complete snapshot contains no members in PGID 601, signalOwnedGroupWith
// (and end-to-end Signal after Wait) MUST NEVER invoke killGroup(601).
func TestOwnershipGuardForbidsKillGroupWhenRootExitedOrPGIDEmpty(t *testing.T) {
	const (
		selfPID  = 500
		instID   = "daemon-500-r9-empty-pgid"
		opA      = "op-A-exited"
		oldPGID  = 601
		oldToken = "tok-601-old"
	)
	procDaemon := lineageProcessInfo{
		PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "tok-d",
		Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon",
	}
	daemonPIDStr := strconv.Itoa(selfPID)
	rootMovedPGID := lineageProcessInfo{
		PID: oldPGID, PPID: selfPID, PGID: 999, StartToken: oldToken, Name: "worker-a",
		Env: map[string]string{
			EnvManaged:        "1",
			EnvDaemonInstance: instID,
			EnvDaemonPID:      daemonPIDStr,
			EnvOperationID:    opA,
		},
	}

	for _, tc := range []struct {
		name      string
		tracked   bool
		rootToken string
		procs     []lineageProcessInfo
	}{
		{
			name:      "tracked_rootExited_empty_complete_snapshot",
			tracked:   true,
			rootToken: "",
			procs:     []lineageProcessInfo{procDaemon},
		},
		{
			name:      "untracked_rootExited_empty_complete_snapshot",
			tracked:   false,
			rootToken: "",
			procs:     []lineageProcessInfo{procDaemon},
		},
		{
			name:      "tracked_root_missing_from_complete_snapshot",
			tracked:   true,
			rootToken: oldToken,
			procs:     []lineageProcessInfo{procDaemon},
		},
		{
			name:      "tracked_root_moved_to_different_pgid",
			tracked:   true,
			rootToken: oldToken,
			procs:     []lineageProcessInfo{procDaemon, rootMovedPGID},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var groupKills, pidKills int
			ops := groupSignalOps{
				selfPID: selfPID,
				snapshotStatus: func() (lineageSnapshotResult, error) {
					return lineageSnapshotResult{processes: tc.procs, incomplete: false}, nil
				},
				inspectPID:          func(int) (lineageProcessInfo, bool) { return lineageProcessInfo{}, false },
				probe:               func(int, string) ProcessProbeStatus { return ProbeExited },
				registry:            func() []TrackedLineageEntry { return nil },
				activeOps:           func() map[string]bool { return nil },
				isProtectedResident: func(int, string, []int) bool { return false },
				liveResidentPIDs:    func() []int { return nil },
				killGroup: func(int, syscall.Signal) error {
					groupKills++
					return nil
				},
				killPID: func(int, syscall.Signal) error {
					pidKills++
					return nil
				},
			}
			tags := LineageTags{}
			if tc.tracked {
				tags = LineageTags{DaemonInstance: instID, DaemonPID: selfPID, OperationID: opA}
			}
			if err := signalOwnedGroupWith(oldPGID, syscall.SIGKILL, oldPGID, tc.rootToken, tc.tracked, tags, ops); err != nil {
				t.Fatalf("signalOwnedGroupWith: %v", err)
			}
			if groupKills != 0 {
				t.Fatalf("dead/unverified/empty PGID %d MUST NEVER receive killGroup, got %d", oldPGID, groupKills)
			}
			if pidKills != 0 {
				t.Fatalf("expected 0 per-PID kills when no verified orphans exist, got %d", pidKills)
			}
		})
	}

	t.Run("end_to_end_Wait_then_Signal_never_calls_killGroup_on_empty_snapshot", func(t *testing.T) {
		cmd := exec.Command("true")
		if err := Start(cmd); err != nil {
			t.Fatalf("Start: %v", err)
		}
		defer Release(cmd)

		if err := Wait(cmd); err != nil {
			t.Fatalf("Wait: %v", err)
		}

		var groupKills atomic.Int32
		groupSignalOpsMu.Lock()
		prevOverride := groupSignalOpsOverride
		groupSignalOpsOverride = func() groupSignalOps {
			return groupSignalOps{
				selfPID: selfPID,
				snapshotStatus: func() (lineageSnapshotResult, error) {
					return lineageSnapshotResult{processes: []lineageProcessInfo{procDaemon}, incomplete: false}, nil
				},
				inspectPID:          func(int) (lineageProcessInfo, bool) { return lineageProcessInfo{}, false },
				probe:               func(int, string) ProcessProbeStatus { return ProbeExited },
				registry:            func() []TrackedLineageEntry { return nil },
				activeOps:           func() map[string]bool { return nil },
				isProtectedResident: func(int, string, []int) bool { return false },
				liveResidentPIDs:    func() []int { return nil },
				killGroup: func(int, syscall.Signal) error {
					groupKills.Add(1)
					return nil
				},
				killPID: func(int, syscall.Signal) error { return nil },
			}
		}
		groupSignalOpsMu.Unlock()
		t.Cleanup(func() {
			groupSignalOpsMu.Lock()
			groupSignalOpsOverride = prevOverride
			groupSignalOpsMu.Unlock()
		})

		if err := Signal(cmd, syscall.SIGKILL); err != nil {
			t.Fatalf("Signal after Wait: %v", err)
		}
		if got := groupKills.Load(); got != 0 {
			t.Fatalf("Signal after Wait MUST NEVER call killGroup on empty snapshot, got %d", got)
		}
	})
}
