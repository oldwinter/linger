//go:build darwin || linux

package process

import (
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// TestRound10DirectRegistryVetoPrecedesAncestorAuthorizationInStaleOrphanReap
// verifies Codex Round-10 P1-1 (path 1): when a dead old daemon's managed root
// 601 is still alive and its untagged non-resident child (610, token) is
// registered in lineageRegistry under a live daemon's operation B,
// ReapStaleOrphans MUST treat 610's direct registry veto as unconditional and
// NEVER fall back to ancestor 601 to signal 610.
func TestRound10DirectRegistryVetoPrecedesAncestorAuthorizationInStaleOrphanReap(t *testing.T) {
	const (
		selfPID  = 500
		deadPID  = 400
		rootPID  = 601
		childPID = 610
		grandPID = 611
		curInst  = "daemon-500-live-r10"
		deadInst = "daemon-400-dead-r10"
		opB      = "op-B-live"
		rootTok  = "1700100001.000001"
		childTok = "1700100002.000002"
		grandTok = "1700100003.000003"
	)

	procDaemon := lineageProcessInfo{
		PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "1700100000.000000",
		Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon",
	}
	procDeadRoot := lineageProcessInfo{
		PID: rootPID, PPID: 1, PGID: rootPID, StartToken: rootTok, Name: "node",
		Env: map[string]string{
			EnvManaged:        "1",
			EnvDaemonInstance: deadInst,
			EnvDaemonPID:      strconv.Itoa(deadPID),
			EnvOperationID:    "op-old-dead",
		},
	}
	procChild := lineageProcessInfo{
		PID: childPID, PPID: rootPID, PGID: rootPID, StartToken: childTok, Name: "sleep",
	}
	procGrand := lineageProcessInfo{
		PID: grandPID, PPID: childPID, PGID: rootPID, StartToken: grandTok, Name: "worker",
	}
	isAlive := func(pid int, _ map[int]lineageProcessInfo) bool {
		return pid == selfPID || pid == rootPID || pid == childPID || pid == grandPID
	}

	t.Run("registered_live_child_vetoed_during_selection_and_recheck", func(t *testing.T) {
		activeOps := map[string]bool{opB: true}
		entries := []TrackedLineageEntry{{
			PID:            childPID,
			StartToken:     childTok,
			OperationID:    opB,
			DaemonInstance: curInst,
			DaemonPID:      selfPID,
		}}
		snapshot := []lineageProcessInfo{procDaemon, procDeadRoot, procChild, procGrand}
		byPID := map[int]lineageProcessInfo{
			selfPID:  procDaemon,
			rootPID:  procDeadRoot,
			childPID: procChild,
			grandPID: procGrand,
		}

		sel := selectStaleOrphansWith(curInst, selfPID, selfPID, entries, activeOps, isAlive)
		matched, _ := sel(snapshot, byPID, map[int]bool{})
		if _, ok := matched[rootPID]; !ok {
			t.Fatalf("expected dead daemon root %d to be selected, got %+v", rootPID, matched)
		}
		if _, ok := matched[childPID]; ok {
			t.Fatalf("child %d registered to live daemon %s MUST be vetoed, got %+v", childPID, opB, matched)
		}
		if _, ok := matched[grandPID]; ok {
			t.Fatalf("grandchild %d under vetoed child %d MUST NOT be selected, got %+v", grandPID, childPID, matched)
		}

		if recheckStaleOrphanLiveProcess(procChild, []lineageProcessInfo{procDeadRoot}, curInst, selfPID, selfPID, entries, activeOps, isAlive) {
			t.Fatal("recheckStaleOrphanLiveProcess fell back to dead root 601 despite direct veto on child 610")
		}
		if recheckStaleOrphanLiveProcess(procGrand, []lineageProcessInfo{procChild, procDeadRoot}, curInst, selfPID, selfPID, entries, activeOps, isAlive) {
			t.Fatal("recheckStaleOrphanLiveProcess walked past vetoed child 610 to dead root 601")
		}

		var signaledMu sync.Mutex
		signaled := make(map[int]int)
		ops := lineageReapOps{
			selfPID:   selfPID,
			termGrace: 5 * time.Millisecond,
			killGrace: 5 * time.Millisecond,
			snapshot:  func() ([]lineageProcessInfo, error) { return snapshot, nil },
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				p, ok := byPID[pid]
				return p, ok
			},
			probe: func(pid int, tok string) ProcessProbeStatus {
				signaledMu.Lock()
				defer signaledMu.Unlock()
				if pid == rootPID && tok == rootTok && signaled[rootPID] > 0 {
					return ProbeExited
				}
				if p, ok := byPID[pid]; ok && p.StartToken == tok {
					return ProbeAlive
				}
				return ProbeExited
			},
			registry:            func() []TrackedLineageEntry { return entries },
			activeOps:           func() map[string]bool { return activeOps },
			isAlive:             isAlive,
			isProtectedResident: func(int, string, []int) bool { return false },
			killPID: func(pid int, _ syscall.Signal) error {
				signaledMu.Lock()
				signaled[pid]++
				signaledMu.Unlock()
				return nil
			},
		}

		rep := runStaleOrphansReap(curInst, selfPID, ops)
		if signaled[childPID] != 0 || signaled[grandPID] != 0 {
			t.Fatalf("ReapStaleOrphans signaled protected child/grandchild: signaled=%v report=%+v", signaled, rep)
		}
		if signaled[rootPID] == 0 {
			t.Fatalf("expected dead root %d to be signaled, got signaled=%v report=%+v", rootPID, signaled, rep)
		}
	})

	t.Run("child_claimed_between_scan_and_lock_vetoed_without_ancestor_fallback", func(t *testing.T) {
		store := &lineageRegistryStore{
			dir:     t.TempDir(),
			entries: make(map[string]lineageRegistryEntry),
			probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
		}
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
		store.activeOpsFn = readActive

		snapshot := []lineageProcessInfo{procDaemon, procDeadRoot, procChild}
		byPID := map[int]lineageProcessInfo{
			selfPID:  procDaemon,
			rootPID:  procDeadRoot,
			childPID: procChild,
		}

		var claimOnce sync.Once
		var childSignals atomic.Int32
		var rootSignals atomic.Int32
		ops := lineageReapOps{
			selfPID:              selfPID,
			termGrace:            5 * time.Millisecond,
			killGrace:            5 * time.Millisecond,
			snapshot:             func() ([]lineageProcessInfo, error) { return snapshot, nil },
			snapshotRegistryWith: store.snapshotWith,
			activeOps:            readActive,
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				if pid == childPID {
					// After scan 1 selected 610 via PPID=601, live daemon op B
					// registers (610, childTok) right before the lock-held check.
					claimOnce.Do(func() {
						activeMu.Lock()
						activeSet[opB] = true
						activeMu.Unlock()
						store.recordBatch([]lineageRegistryEntry{{
							PID:            childPID,
							StartToken:     childTok,
							OperationID:    opB,
							DaemonInstance: curInst,
							DaemonPID:      selfPID,
						}})
					})
				}
				p, ok := byPID[pid]
				return p, ok
			},
			probe: func(pid int, tok string) ProcessProbeStatus {
				if pid == rootPID && tok == rootTok && rootSignals.Load() > 0 {
					return ProbeExited
				}
				if p, ok := byPID[pid]; ok && p.StartToken == tok {
					return ProbeAlive
				}
				return ProbeExited
			},
			isAlive:             isAlive,
			isProtectedResident: func(int, string, []int) bool { return false },
			killPID: func(pid int, _ syscall.Signal) error {
				if pid == childPID {
					childSignals.Add(1)
				}
				if pid == rootPID {
					rootSignals.Add(1)
				}
				return nil
			},
		}

		rep := runStaleOrphansReap(curInst, selfPID, ops)
		if childSignals.Load() != 0 {
			t.Fatalf("child %d claimed by live daemon %s before lock received %d signals (report=%+v)", childPID, opB, childSignals.Load(), rep)
		}
		if rootSignals.Load() == 0 {
			t.Fatalf("expected dead root %d to still be signaled, got report=%+v", rootPID, rep)
		}
	})
}

// TestRound10DirectRegistryVetoPrecedesAncestorAuthorizationInDaemonShutdownReap
// verifies Codex Round-10 P1-1 (path 2): during daemon shutdown cleanup
// (ReapDaemonLineage), a child (610, token) under the shutting-down daemon's
// root 601 that is registered in lineageRegistry under an external live daemon
// MUST be unconditionally vetoed without falling back to ancestor 601.
func TestRound10DirectRegistryVetoPrecedesAncestorAuthorizationInDaemonShutdownReap(t *testing.T) {
	const (
		selfPID   = 500
		extDaemon = 900
		rootPID   = 601
		childPID  = 610
		grandPID  = 611
		selfInst  = "daemon-500-shutdown-r10"
		extInst   = "daemon-900-external-r10"
		rootTok   = "1700200001.000001"
		childTok  = "1700200002.000002"
		grandTok  = "1700200003.000003"
	)

	procDaemon := lineageProcessInfo{
		PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "1700200000.000000",
		Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon",
	}
	procOwnRoot := lineageProcessInfo{
		PID: rootPID, PPID: selfPID, PGID: rootPID, StartToken: rootTok, Name: "node",
		Env: map[string]string{
			EnvManaged:        "1",
			EnvDaemonInstance: selfInst,
			EnvDaemonPID:      strconv.Itoa(selfPID),
			EnvOperationID:    "op-own-shutdown",
		},
	}
	procChild := lineageProcessInfo{
		PID: childPID, PPID: rootPID, PGID: rootPID, StartToken: childTok, Name: "sleep",
	}
	procGrand := lineageProcessInfo{
		PID: grandPID, PPID: childPID, PGID: rootPID, StartToken: grandTok, Name: "worker",
	}
	snapshot := []lineageProcessInfo{procDaemon, procOwnRoot, procChild, procGrand}
	byPID := map[int]lineageProcessInfo{
		selfPID:  procDaemon,
		rootPID:  procOwnRoot,
		childPID: procChild,
		grandPID: procGrand,
	}

	t.Run("foreign_registered_child_vetoed_during_selection_and_recheck", func(t *testing.T) {
		entries := []TrackedLineageEntry{{
			PID:            childPID,
			StartToken:     childTok,
			OperationID:    "op-external-live",
			DaemonInstance: extInst,
			DaemonPID:      extDaemon,
		}}

		sel := selectDaemonLineageTargets(selfInst, selfPID, selfPID, entries)
		matched, _ := sel(snapshot, byPID, map[int]bool{})
		if _, ok := matched[rootPID]; !ok {
			t.Fatalf("expected own root %d to be selected, got %+v", rootPID, matched)
		}
		if _, ok := matched[childPID]; ok {
			t.Fatalf("child %d registered to external daemon MUST be vetoed, got %+v", childPID, matched)
		}
		if _, ok := matched[grandPID]; ok {
			t.Fatalf("grandchild %d under foreign-registered child %d MUST NOT be selected, got %+v", grandPID, childPID, matched)
		}

		if recheckDaemonLiveProcess(procChild, []lineageProcessInfo{procOwnRoot, procDaemon}, selfInst, selfPID, selfPID, entries, nil) {
			t.Fatal("recheckDaemonLiveProcess fell back to own root 601 despite external daemon registry veto on child 610")
		}
		if recheckDaemonLiveProcess(procGrand, []lineageProcessInfo{procChild, procOwnRoot, procDaemon}, selfInst, selfPID, selfPID, entries, nil) {
			t.Fatal("recheckDaemonLiveProcess walked past external-registered child 610 to own root 601")
		}

		var signaledMu sync.Mutex
		signaled := make(map[int]int)
		ops := lineageReapOps{
			selfPID:   selfPID,
			termGrace: 5 * time.Millisecond,
			killGrace: 5 * time.Millisecond,
			snapshot:  func() ([]lineageProcessInfo, error) { return snapshot, nil },
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				p, ok := byPID[pid]
				return p, ok
			},
			probe: func(pid int, tok string) ProcessProbeStatus {
				signaledMu.Lock()
				defer signaledMu.Unlock()
				if pid == rootPID && tok == rootTok && signaled[rootPID] > 0 {
					return ProbeExited
				}
				if p, ok := byPID[pid]; ok && p.StartToken == tok {
					return ProbeAlive
				}
				return ProbeExited
			},
			registry:            func() []TrackedLineageEntry { return entries },
			isProtectedResident: func(int, string, []int) bool { return false },
			killPID: func(pid int, _ syscall.Signal) error {
				signaledMu.Lock()
				signaled[pid]++
				signaledMu.Unlock()
				return nil
			},
		}

		rep := runDaemonLineageReap(selfInst, selfPID, ops)
		if signaled[childPID] != 0 || signaled[grandPID] != 0 {
			t.Fatalf("shutdown cleanup signaled external daemon child/grandchild: signaled=%v report=%+v", signaled, rep)
		}
		if signaled[rootPID] == 0 {
			t.Fatalf("expected own root %d to be signaled, got signaled=%v report=%+v", rootPID, signaled, rep)
		}
	})

	t.Run("foreign_claim_before_lock_vetoes_shutdown_signal_without_ancestor_fallback", func(t *testing.T) {
		store := &lineageRegistryStore{
			dir:     t.TempDir(),
			entries: make(map[string]lineageRegistryEntry),
			probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
		}
		var claimOnce sync.Once
		var childSignals atomic.Int32
		var rootSignals atomic.Int32
		ops := lineageReapOps{
			selfPID:   selfPID,
			termGrace: 5 * time.Millisecond,
			killGrace: 5 * time.Millisecond,
			snapshot: func() ([]lineageProcessInfo, error) {
				return []lineageProcessInfo{procDaemon, procOwnRoot, procChild}, nil
			},
			snapshotRegistryWith: store.snapshotWith,
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				if pid == childPID {
					claimOnce.Do(func() {
						store.recordBatch([]lineageRegistryEntry{{
							PID:            childPID,
							StartToken:     childTok,
							OperationID:    "op-external-live",
							DaemonInstance: extInst,
							DaemonPID:      extDaemon,
						}})
					})
				}
				p, ok := byPID[pid]
				return p, ok
			},
			probe: func(pid int, tok string) ProcessProbeStatus {
				if pid == rootPID && tok == rootTok && rootSignals.Load() > 0 {
					return ProbeExited
				}
				if p, ok := byPID[pid]; ok && p.StartToken == tok {
					return ProbeAlive
				}
				return ProbeExited
			},
			isProtectedResident: func(int, string, []int) bool { return false },
			killPID: func(pid int, _ syscall.Signal) error {
				if pid == childPID {
					childSignals.Add(1)
				}
				if pid == rootPID {
					rootSignals.Add(1)
				}
				return nil
			},
		}

		rep := runDaemonLineageReap(selfInst, selfPID, ops)
		if childSignals.Load() != 0 {
			t.Fatalf("child %d claimed by external daemon before lock received %d signals (report=%+v)", childPID, childSignals.Load(), rep)
		}
		if rootSignals.Load() == 0 {
			t.Fatalf("expected own root %d to still be signaled, got report=%+v", rootPID, rep)
		}
	})
}

// TestRound10OperationLineageRefusesEnvReadFailedDescendantWithoutSelfProof
// verifies Codex Round-10 P1-2 (path 2): ReapOperationLineage(A) with live
// verified root 601 and unregistered non-resident child 610 (PPID=PGID=601)
// whose environment failed to read (either LINGERX_OP_ID=B\x00BROKEN\x00 or
// pure EnvReadFailed=true) MUST NEVER signal 610 via ancestor 601.
func TestRound10OperationLineageRefusesEnvReadFailedDescendantWithoutSelfProof(t *testing.T) {
	const (
		selfPID  = 500
		rootPID  = 601
		childPID = 610
		instID   = "daemon-500-envfail-r10"
		opA      = "op-A"
		opB      = "op-B"
		rootTok  = "1700300001.000001"
		childTok = "1700300002.000002"
	)

	procDaemon := lineageProcessInfo{
		PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "1700300000.000000",
		Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon",
	}
	procRootA := lineageProcessInfo{
		PID: rootPID, PPID: selfPID, PGID: rootPID, StartToken: rootTok, Name: "node",
		Env: map[string]string{
			EnvManaged:        "1",
			EnvDaemonInstance: instID,
			EnvDaemonPID:      strconv.Itoa(selfPID),
			EnvOperationID:    opA,
		},
	}
	isAlive := func(pid int, _ map[int]lineageProcessInfo) bool {
		return pid == selfPID || pid == rootPID || pid == childPID
	}

	for _, tc := range []struct {
		name  string
		child lineageProcessInfo
	}{
		{
			name: "corrupted_env_preserving_opB_and_EnvReadFailed",
			child: lineageProcessInfo{
				PID: childPID, PPID: rootPID, PGID: rootPID, StartToken: childTok, Name: "worker",
				Env:           map[string]string{EnvOperationID: opB},
				EnvReadFailed: true,
			},
		},
		{
			name: "pure_EnvReadFailed_nil_env",
			child: lineageProcessInfo{
				PID: childPID, PPID: rootPID, PGID: rootPID, StartToken: childTok, Name: "sleep",
				EnvReadFailed: true,
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			snapshot := []lineageProcessInfo{procDaemon, procRootA, tc.child}
			byPID := map[int]lineageProcessInfo{
				selfPID:  procDaemon,
				rootPID:  procRootA,
				childPID: tc.child,
			}

			sel := selectOperationLineageTargetsWith(opA, instID, selfPID, nil, isAlive, nil)
			matched, _ := sel(snapshot, byPID, map[int]bool{})
			if _, ok := matched[rootPID]; !ok {
				t.Fatalf("expected verified root %d matched, got %+v", rootPID, matched)
			}
			if _, ok := matched[childPID]; ok {
				t.Fatalf("EnvReadFailed unregistered child %d MUST NOT be matched via root %d: %+v", childPID, rootPID, matched)
			}

			if recheckOperationLiveProcess(tc.child, []lineageProcessInfo{procRootA, procDaemon}, opA, instID, selfPID, nil, nil, isAlive) {
				t.Fatalf("recheckOperationLiveProcess(%s) MUST refuse EnvReadFailed child 610 despite live root 601", tc.name)
			}

			var childSignals atomic.Int32
			var rootSignals atomic.Int32
			ops := lineageReapOps{
				selfPID:   selfPID,
				termGrace: 5 * time.Millisecond,
				killGrace: 5 * time.Millisecond,
				snapshot:  func() ([]lineageProcessInfo, error) { return snapshot, nil },
				inspectPID: func(pid int) (lineageProcessInfo, bool) {
					p, ok := byPID[pid]
					return p, ok
				},
				probe: func(pid int, tok string) ProcessProbeStatus {
					if pid == rootPID && tok == rootTok && rootSignals.Load() > 0 {
						return ProbeExited
					}
					if p, ok := byPID[pid]; ok && p.StartToken == tok {
						return ProbeAlive
					}
					return ProbeExited
				},
				registry:            func() []TrackedLineageEntry { return nil },
				activeOps:           func() map[string]bool { return nil },
				isAlive:             isAlive,
				isProtectedResident: func(int, string, []int) bool { return false },
				killPID: func(pid int, _ syscall.Signal) error {
					if pid == childPID {
						childSignals.Add(1)
					}
					if pid == rootPID {
						rootSignals.Add(1)
					}
					return nil
				},
			}

			rep := runOperationLineageReap(opA, instID, ops)
			if childSignals.Load() != 0 {
				t.Fatalf("ReapOperationLineage(%s) signaled EnvReadFailed child 610 %d times (report=%+v)", tc.name, childSignals.Load(), rep)
			}
			if rootSignals.Load() == 0 {
				t.Fatalf("expected verified root %d to be signaled, got report=%+v", rootPID, rep)
			}
		})
	}

	t.Run("env_read_fails_during_live_inspect_refuses_ancestor_fallback", func(t *testing.T) {
		readableChild := lineageProcessInfo{
			PID: childPID, PPID: rootPID, PGID: rootPID, StartToken: childTok, Name: "sleep",
		}
		unreadableChild := lineageProcessInfo{
			PID: childPID, PPID: rootPID, PGID: rootPID, StartToken: childTok, Name: "sleep",
			EnvReadFailed: true,
		}
		snapshot := []lineageProcessInfo{procDaemon, procRootA, readableChild}

		var childSignals atomic.Int32
		var rootSignals atomic.Int32
		ops := lineageReapOps{
			selfPID:   selfPID,
			termGrace: 5 * time.Millisecond,
			killGrace: 5 * time.Millisecond,
			snapshot:  func() ([]lineageProcessInfo, error) { return snapshot, nil },
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				switch pid {
				case selfPID:
					return procDaemon, true
				case rootPID:
					return procRootA, true
				case childPID:
					return unreadableChild, true
				default:
					return lineageProcessInfo{}, false
				}
			},
			probe: func(pid int, tok string) ProcessProbeStatus {
				if pid == rootPID && tok == rootTok && rootSignals.Load() > 0 {
					return ProbeExited
				}
				if (pid == rootPID && tok == rootTok) || (pid == childPID && tok == childTok) {
					return ProbeAlive
				}
				return ProbeExited
			},
			registry:            func() []TrackedLineageEntry { return nil },
			activeOps:           func() map[string]bool { return nil },
			isAlive:             isAlive,
			isProtectedResident: func(int, string, []int) bool { return false },
			killPID: func(pid int, _ syscall.Signal) error {
				if pid == childPID {
					childSignals.Add(1)
				}
				if pid == rootPID {
					rootSignals.Add(1)
				}
				return nil
			},
		}

		rep := runOperationLineageReap(opA, instID, ops)
		if childSignals.Load() != 0 {
			t.Fatalf("child 610 with EnvReadFailed=true during inspectPID received %d signals (report=%+v)", childSignals.Load(), rep)
		}
		if rootSignals.Load() == 0 {
			t.Fatalf("expected verified root %d to be signaled, got report=%+v", rootPID, rep)
		}
	})

	t.Run("direct_opA_registry_proof_still_reaped_when_EnvReadFailed", func(t *testing.T) {
		unreadableRegistered := lineageProcessInfo{
			PID: childPID, PPID: rootPID, PGID: rootPID, StartToken: childTok, Name: "sleep",
			EnvReadFailed: true,
		}
		entries := []TrackedLineageEntry{{
			PID:            childPID,
			StartToken:     childTok,
			OperationID:    opA,
			DaemonInstance: instID,
			DaemonPID:      selfPID,
		}}
		snapshot := []lineageProcessInfo{procDaemon, procRootA, unreadableRegistered}
		byPID := map[int]lineageProcessInfo{
			selfPID:  procDaemon,
			rootPID:  procRootA,
			childPID: unreadableRegistered,
		}

		var childSignals atomic.Int32
		var rootSignals atomic.Int32
		ops := lineageReapOps{
			selfPID:   selfPID,
			termGrace: 5 * time.Millisecond,
			killGrace: 5 * time.Millisecond,
			snapshot:  func() ([]lineageProcessInfo, error) { return snapshot, nil },
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				p, ok := byPID[pid]
				return p, ok
			},
			probe: func(pid int, tok string) ProcessProbeStatus {
				if pid == rootPID && tok == rootTok && rootSignals.Load() > 0 {
					return ProbeExited
				}
				if pid == childPID && tok == childTok && childSignals.Load() > 0 {
					return ProbeExited
				}
				if p, ok := byPID[pid]; ok && p.StartToken == tok {
					return ProbeAlive
				}
				return ProbeExited
			},
			registry:            func() []TrackedLineageEntry { return entries },
			activeOps:           func() map[string]bool { return nil },
			isAlive:             isAlive,
			isProtectedResident: func(int, string, []int) bool { return false },
			killPID: func(pid int, _ syscall.Signal) error {
				if pid == childPID {
					childSignals.Add(1)
				}
				if pid == rootPID {
					rootSignals.Add(1)
				}
				return nil
			},
		}

		rep := runOperationLineageReap(opA, instID, ops)
		if childSignals.Load() == 0 {
			t.Fatalf("directly registered opA child 610 (SIP/EnvReadFailed) should still be reaped, got report=%+v", rep)
		}
	})
}
