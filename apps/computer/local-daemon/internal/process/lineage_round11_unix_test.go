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

// TestRound11DaemonShutdownHonorsActiveOpsAndBlocksCrossOpFallback verifies
// Codex Round-11 P1-1 (repros 1 & 2):
//  1. During ReapDaemonLineage shutdown cleanup, an unregistered non-resident
//     child 610 under own-instance root 601 (opA) that carries readable
//     LINGERX_OP_ID=opB (with opB active) MUST be hard-vetoed (never
//     directMatchAbsent falling back to 601).
//  2. During ReapDaemonLineage shutdown cleanup, a child 610 registered under
//     the same daemon instance for an active operation opB MUST be hard-vetoed
//     (never directMatchAllowed), both during selection and inside the
//     lineageRegistry.mu locked recheck.
func TestRound11DaemonShutdownHonorsActiveOpsAndBlocksCrossOpFallback(t *testing.T) {
	const (
		selfPID  = 500
		rootPID  = 601
		childPID = 610
		grandPID = 611
		selfInst = "daemon-500-shutdown-r11"
		opA      = "op-A-finished"
		opB      = "op-B-active"
		rootTok  = "1701100001.000001"
		childTok = "1701100002.000002"
		grandTok = "1701100003.000003"
	)

	procDaemon := lineageProcessInfo{
		PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "1701100000.000000",
		Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon",
	}
	procOwnRootA := lineageProcessInfo{
		PID: rootPID, PPID: selfPID, PGID: rootPID, StartToken: rootTok, Name: "node",
		Env: map[string]string{
			EnvManaged:        "1",
			EnvDaemonInstance: selfInst,
			EnvDaemonPID:      strconv.Itoa(selfPID),
			EnvOperationID:    opA,
		},
	}

	t.Run("unregistered_child_with_readable_active_opB_vetoed", func(t *testing.T) {
		procChildB := lineageProcessInfo{
			PID: childPID, PPID: rootPID, PGID: rootPID, StartToken: childTok, Name: "worker",
			Env: map[string]string{EnvOperationID: opB},
		}
		procGrand := lineageProcessInfo{
			PID: grandPID, PPID: childPID, PGID: rootPID, StartToken: grandTok, Name: "helper",
		}
		snapshot := []lineageProcessInfo{procDaemon, procOwnRootA, procChildB, procGrand}
		byPID := map[int]lineageProcessInfo{
			selfPID:  procDaemon,
			rootPID:  procOwnRootA,
			childPID: procChildB,
			grandPID: procGrand,
		}
		activeOps := map[string]bool{opB: true}

		verdict, _, _ := evaluateDaemonDirectWith(procChildB, selfInst, selfPID, selfPID, nil, activeOps)
		if verdict != directMatchVetoed {
			t.Fatalf("evaluateDaemonDirectWith(active opB child) = %v, want directMatchVetoed", verdict)
		}

		sel := selectDaemonLineageTargetsWith(selfInst, selfPID, selfPID, nil, activeOps)
		matched, _ := sel(snapshot, byPID, map[int]bool{})
		if _, ok := matched[rootPID]; !ok {
			t.Fatalf("expected own root %d to be selected, got %+v", rootPID, matched)
		}
		if _, ok := matched[childPID]; ok {
			t.Fatalf("unregistered active opB child %d MUST be vetoed, got %+v", childPID, matched)
		}
		if _, ok := matched[grandPID]; ok {
			t.Fatalf("grandchild %d under active opB child %d MUST be vetoed, got %+v", grandPID, childPID, matched)
		}

		if recheckDaemonLiveProcess(procChildB, []lineageProcessInfo{procOwnRootA, procDaemon}, selfInst, selfPID, selfPID, nil, activeOps) {
			t.Fatal("recheckDaemonLiveProcess fell back to root 601 despite active opB on child 610")
		}
		if recheckDaemonLiveProcess(procGrand, []lineageProcessInfo{procChildB, procOwnRootA, procDaemon}, selfInst, selfPID, selfPID, nil, activeOps) {
			t.Fatal("recheckDaemonLiveProcess walked past active opB child 610 to root 601")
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
			registry:            func() []TrackedLineageEntry { return nil },
			activeOps:           func() map[string]bool { return activeOps },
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
			t.Fatalf("ReapDaemonLineage signaled active opB child/grandchild: signaled=%v report=%+v", signaled, rep)
		}
		if signaled[rootPID] == 0 {
			t.Fatalf("expected own root %d to be signaled, got signaled=%v report=%+v", rootPID, signaled, rep)
		}
	})

	t.Run("same_instance_registered_active_opB_vetoed_static_and_lock_race", func(t *testing.T) {
		procChildUntagged := lineageProcessInfo{
			PID: childPID, PPID: rootPID, PGID: rootPID, StartToken: childTok, Name: "sleep",
		}
		entries := []TrackedLineageEntry{{
			PID:            childPID,
			StartToken:     childTok,
			OperationID:    opB,
			DaemonInstance: selfInst,
			DaemonPID:      selfPID,
		}}
		activeOps := map[string]bool{opB: true}
		snapshot := []lineageProcessInfo{procDaemon, procOwnRootA, procChildUntagged}
		byPID := map[int]lineageProcessInfo{
			selfPID:  procDaemon,
			rootPID:  procOwnRootA,
			childPID: procChildUntagged,
		}

		verdict, _, _ := evaluateDaemonDirectWith(procChildUntagged, selfInst, selfPID, selfPID, indexRegistryEntriesByIdentity(entries), activeOps)
		if verdict != directMatchVetoed {
			t.Fatalf("evaluateDaemonDirectWith(same-instance registered active opB) = %v, want directMatchVetoed", verdict)
		}

		sel := selectDaemonLineageTargetsWith(selfInst, selfPID, selfPID, entries, activeOps)
		matched, _ := sel(snapshot, byPID, map[int]bool{})
		if _, ok := matched[childPID]; ok {
			t.Fatalf("same-instance registered active opB child %d MUST be vetoed, got %+v", childPID, matched)
		}
		if recheckDaemonLiveProcess(procChildUntagged, []lineageProcessInfo{procOwnRootA, procDaemon}, selfInst, selfPID, selfPID, entries, activeOps) {
			t.Fatal("recheckDaemonLiveProcess allowed same-instance registered active opB child 610")
		}

		// Dynamic race: scan 1 sees child 610 unregistered under 601, then opB
		// activates and registers (610, childTok) under selfInst before lock.
		store := &lineageRegistryStore{
			dir:     t.TempDir(),
			entries: make(map[string]lineageRegistryEntry),
			probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
		}
		var activeMu sync.Mutex
		liveActive := map[string]bool{}
		readActive := func() map[string]bool {
			activeMu.Lock()
			defer activeMu.Unlock()
			out := make(map[string]bool, len(liveActive))
			for k, v := range liveActive {
				out[k] = v
			}
			return out
		}
		store.activeOpsFn = readActive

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
					claimOnce.Do(func() {
						activeMu.Lock()
						liveActive[opB] = true
						activeMu.Unlock()
						store.recordBatch([]lineageRegistryEntry{{
							PID:            childPID,
							StartToken:     childTok,
							OperationID:    opB,
							DaemonInstance: selfInst,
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
			t.Fatalf("same-instance registered active opB child %d received %d signals (report=%+v)", childPID, childSignals.Load(), rep)
		}
		if rootSignals.Load() == 0 {
			t.Fatalf("expected own root %d to be signaled, got report=%+v", rootPID, rep)
		}
	})
}

// TestRound11StaleOrphansBlocksCrossOpAncestorFallbackWhenActiveOpsEmpty
// verifies Codex Round-11 P1-1 (repro 3): during startup ReapStaleOrphans when
// activeOps is empty, a child 610 carrying explicit LINGERX_OP_ID=opB (opB !=
// opA) under dead old root 601 (opA) MUST NEVER be signaled via ancestor 601.
// Only a child with its own independent dead-orphan proof or matching opA may
// be reaped.
func TestRound11StaleOrphansBlocksCrossOpAncestorFallbackWhenActiveOpsEmpty(t *testing.T) {
	const (
		selfPID  = 500
		deadPID  = 400
		rootPID  = 601
		midPID   = 605
		childPID = 610
		grandPID = 611
		samePID  = 612
		indepPID = 613
		curInst  = "daemon-500-startup-r11"
		deadInst = "daemon-400-dead-r11"
		opA      = "op-A-dead-root"
		opB      = "op-B-other"
		rootTok  = "1701200001.000001"
		midTok   = "1701200005.000005"
		childTok = "1701200010.000010"
		grandTok = "1701200011.000011"
		sameTok  = "1701200012.000012"
		indepTok = "1701200013.000013"
	)

	procDaemon := lineageProcessInfo{
		PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "1701200000.000000",
		Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon",
	}
	procDeadRootA := lineageProcessInfo{
		PID: rootPID, PPID: 1, PGID: rootPID, StartToken: rootTok, Name: "node",
		Env: map[string]string{
			EnvManaged:        "1",
			EnvDaemonInstance: deadInst,
			EnvDaemonPID:      strconv.Itoa(deadPID),
			EnvOperationID:    opA,
		},
	}
	procUntaggedMid := lineageProcessInfo{
		PID: midPID, PPID: rootPID, PGID: rootPID, StartToken: midTok, Name: "sh",
	}
	procCrossOpChild := lineageProcessInfo{
		PID: childPID, PPID: rootPID, PGID: rootPID, StartToken: childTok, Name: "worker",
		Env: map[string]string{EnvOperationID: opB},
	}
	procCrossOpViaMid := lineageProcessInfo{
		PID: childPID, PPID: midPID, PGID: rootPID, StartToken: childTok, Name: "worker",
		Env: map[string]string{EnvOperationID: opB},
	}
	procGrandUnderCrossOp := lineageProcessInfo{
		PID: grandPID, PPID: childPID, PGID: rootPID, StartToken: grandTok, Name: "helper",
	}
	procSameOpChild := lineageProcessInfo{
		PID: samePID, PPID: rootPID, PGID: rootPID, StartToken: sameTok, Name: "sub-a",
		Env: map[string]string{EnvOperationID: opA},
	}
	procIndependentDeadOpB := lineageProcessInfo{
		PID: indepPID, PPID: rootPID, PGID: rootPID, StartToken: indepTok, Name: "dead-b",
		Env: map[string]string{
			EnvManaged:        "1",
			EnvDaemonInstance: deadInst,
			EnvDaemonPID:      strconv.Itoa(deadPID),
			EnvOperationID:    opB,
		},
	}

	isAlive := func(pid int, _ map[int]lineageProcessInfo) bool {
		return pid != deadPID
	}

	t.Run("direct_child_carrying_opB_refused_under_dead_root_opA_with_empty_activeOps", func(t *testing.T) {
		snapshot := []lineageProcessInfo{procDaemon, procDeadRootA, procCrossOpChild, procGrandUnderCrossOp, procSameOpChild, procIndependentDeadOpB}
		byPID := make(map[int]lineageProcessInfo, len(snapshot))
		for _, p := range snapshot {
			byPID[p.PID] = p
		}

		sel := selectStaleOrphansWith(curInst, selfPID, selfPID, nil, nil, isAlive)
		matched, _ := sel(snapshot, byPID, map[int]bool{})
		if _, ok := matched[rootPID]; !ok {
			t.Fatalf("expected dead root %d matched, got %+v", rootPID, matched)
		}
		if _, ok := matched[childPID]; ok {
			t.Fatalf("cross-op child %d (opB) MUST NOT ride on dead root %d (opA) when activeOps is empty: %+v", childPID, rootPID, matched)
		}
		if _, ok := matched[grandPID]; ok {
			t.Fatalf("grandchild %d under cross-op child %d MUST NOT be matched: %+v", grandPID, childPID, matched)
		}
		if _, ok := matched[samePID]; !ok {
			t.Fatalf("same-op child %d (opA) under dead root %d (opA) should still be matched", samePID, rootPID)
		}
		if _, ok := matched[indepPID]; !ok {
			t.Fatalf("child %d with its own dead-daemon proof for opB should still be independently matched", indepPID)
		}

		if recheckStaleOrphanLiveProcess(procCrossOpChild, []lineageProcessInfo{procDeadRootA}, curInst, selfPID, selfPID, nil, nil, isAlive) {
			t.Fatal("recheckStaleOrphanLiveProcess fell back to dead root 601 (opA) for child 610 (opB)")
		}
		if recheckStaleOrphanLiveProcess(procGrandUnderCrossOp, []lineageProcessInfo{procCrossOpChild, procDeadRootA}, curInst, selfPID, selfPID, nil, nil, isAlive) {
			t.Fatal("recheckStaleOrphanLiveProcess walked past cross-op child 610 (opB) to dead root 601 (opA)")
		}
		if !recheckStaleOrphanLiveProcess(procSameOpChild, []lineageProcessInfo{procDeadRootA}, curInst, selfPID, selfPID, nil, nil, isAlive) {
			t.Fatal("recheckStaleOrphanLiveProcess should still allow same-op child 612 (opA) under dead root 601 (opA)")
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
				if signaled[pid] > 0 {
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
				signaledMu.Lock()
				signaled[pid]++
				signaledMu.Unlock()
				return nil
			},
		}

		rep := runStaleOrphansReap(curInst, selfPID, ops)
		if signaled[childPID] != 0 || signaled[grandPID] != 0 {
			t.Fatalf("ReapStaleOrphans signaled cross-op child/grandchild: signaled=%v report=%+v", signaled, rep)
		}
		if signaled[rootPID] == 0 || signaled[samePID] == 0 || signaled[indepPID] == 0 {
			t.Fatalf("expected dead root, same-op child, and independent dead opB to be signaled: signaled=%v report=%+v", signaled, rep)
		}
	})

	t.Run("cross_op_child_under_untagged_intermediate_parent_and_opless_root_refused", func(t *testing.T) {
		snapshot := []lineageProcessInfo{procDaemon, procDeadRootA, procUntaggedMid, procCrossOpViaMid}
		byPID := make(map[int]lineageProcessInfo, len(snapshot))
		for _, p := range snapshot {
			byPID[p.PID] = p
		}

		sel := selectStaleOrphansWith(curInst, selfPID, selfPID, nil, nil, isAlive)
		matched, _ := sel(snapshot, byPID, map[int]bool{})
		if _, ok := matched[midPID]; !ok {
			t.Fatalf("expected untagged intermediate parent %d matched under dead root %d", midPID, rootPID)
		}
		if _, ok := matched[childPID]; ok {
			t.Fatalf("cross-op child %d (opB) MUST NOT inherit opA through untagged intermediate parent %d", childPID, midPID)
		}
		if recheckStaleOrphanLiveProcess(procCrossOpViaMid, []lineageProcessInfo{procUntaggedMid, procDeadRootA}, curInst, selfPID, selfPID, nil, nil, isAlive) {
			t.Fatal("recheckStaleOrphanLiveProcess allowed cross-op child 610 (opB) via untagged mid 605 -> dead root 601 (opA)")
		}

		oplessDeadRoot := lineageProcessInfo{
			PID: rootPID, PPID: 1, PGID: rootPID, StartToken: rootTok, Name: "node",
			Env: map[string]string{
				EnvManaged:        "1",
				EnvDaemonInstance: deadInst,
				EnvDaemonPID:      strconv.Itoa(deadPID),
			},
		}
		if recheckStaleOrphanLiveProcess(procCrossOpChild, []lineageProcessInfo{oplessDeadRoot}, curInst, selfPID, selfPID, nil, nil, isAlive) {
			t.Fatal("recheckStaleOrphanLiveProcess allowed opB child 610 via op-less dead root 601")
		}
	})

	t.Run("daemon_shutdown_also_blocks_cross_op_fallback_when_activeOps_empty", func(t *testing.T) {
		ownRootA := lineageProcessInfo{
			PID: rootPID, PPID: selfPID, PGID: rootPID, StartToken: rootTok, Name: "node",
			Env: map[string]string{
				EnvManaged:        "1",
				EnvDaemonInstance: curInst,
				EnvDaemonPID:      strconv.Itoa(selfPID),
				EnvOperationID:    opA,
			},
		}
		snapshot := []lineageProcessInfo{procDaemon, ownRootA, procCrossOpChild}
		byPID := map[int]lineageProcessInfo{
			selfPID:  procDaemon,
			rootPID:  ownRootA,
			childPID: procCrossOpChild,
		}
		sel := selectDaemonLineageTargetsWith(curInst, selfPID, selfPID, nil, nil)
		matched, _ := sel(snapshot, byPID, map[int]bool{})
		if _, ok := matched[childPID]; ok {
			t.Fatalf("ReapDaemonLineage MUST NOT match cross-op child %d (opB) via root %d (opA)", childPID, rootPID)
		}
		if recheckDaemonLiveProcess(procCrossOpChild, []lineageProcessInfo{ownRootA, procDaemon}, curInst, selfPID, selfPID, nil, nil) {
			t.Fatal("recheckDaemonLiveProcess MUST NOT allow cross-op child 610 (opB) via root 601 (opA)")
		}
	})
}

// TestRound11WhitespaceKeySpoofAndDuplicateTagConflictVetoProcessReapers
// verifies Codex Round-11 P1-3 end-to-end across process lineage reapers:
//  1. "LINGERX_OP_ID=B\x00BROKEN\x00 LINGERX_OP_ID=A\x00" preserves OpID="B"
//     (never overwritten by leading-space " LINGERX_OP_ID=A") and vetoes
//     reaping even with stale registry entry A and active op B.
//  2. Duplicate conflicting "LINGERX_OP_ID=B\x00LINGERX_OP_ID=A\x00" or
//     "LINGERX_OP_ID=A\x00LINGERX_OP_ID=B\x00" sets EnvTagConflict=true and
//     unconditionally hard-vetoes reaping even with stale registry entry A and
//     empty activeOps.
func TestRound11WhitespaceKeySpoofAndDuplicateTagConflictVetoProcessReapers(t *testing.T) {
	const (
		selfPID  = 500
		deadPID  = 400
		rootPID  = 601
		childPID = 610
		curInst  = "daemon-500-r11-p1-3"
		deadInst = "daemon-400-dead-r11-p1-3"
		opA      = "A"
		opB      = "B"
		rootTok  = "1701300001.000001"
		childTok = "1701300010.000010"
	)

	parseRawEntries := func(entries ...string) (map[string]string, bool, bool) {
		var env map[string]string
		envOK := true
		conflict := false
		for _, e := range entries {
			RecordPOSIXTrackedEnvEntry(e, &env, &envOK, &conflict)
		}
		return env, envOK, conflict
	}

	procDaemon := lineageProcessInfo{
		PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "1701300000.000000",
		Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon",
	}
	procOwnRootA := lineageProcessInfo{
		PID: rootPID, PPID: selfPID, PGID: rootPID, StartToken: rootTok, Name: "node",
		Env: map[string]string{
			EnvManaged:        "1",
			EnvDaemonInstance: curInst,
			EnvDaemonPID:      strconv.Itoa(selfPID),
			EnvOperationID:    opA,
		},
	}
	staleEntryOwnA := []TrackedLineageEntry{{
		PID:            childPID,
		StartToken:     childTok,
		OperationID:    opA,
		DaemonInstance: curInst,
		DaemonPID:      selfPID,
	}}
	staleEntryDeadA := []TrackedLineageEntry{{
		PID:            childPID,
		StartToken:     childTok,
		OperationID:    opA,
		DaemonInstance: deadInst,
		DaemonPID:      deadPID,
	}}
	isAlive := func(pid int, _ map[int]lineageProcessInfo) bool {
		return pid != deadPID
	}

	t.Run("leading_space_key_does_not_overwrite_opB_and_vetoes_reap", func(t *testing.T) {
		env, envOK, conflict := parseRawEntries("LINGERX_OP_ID=B", "BROKEN", " LINGERX_OP_ID=A")
		if envOK || conflict {
			t.Fatalf("parseRawEntries = (env=%v, envOK=%v, conflict=%v), want envOK=false conflict=false", env, envOK, conflict)
		}
		if env[EnvOperationID] != opB {
			t.Fatalf("env[LINGERX_OP_ID] = %q, want %q", env[EnvOperationID], opB)
		}

		procChild := lineageProcessInfo{
			PID: childPID, PPID: rootPID, PGID: rootPID, StartToken: childTok, Name: "worker",
			Env:            env,
			EnvReadFailed:  !envOK,
			EnvTagConflict: conflict,
		}
		activeOps := map[string]bool{opB: true}
		snapshot := []lineageProcessInfo{procDaemon, procOwnRootA, procChild}
		byPID := map[int]lineageProcessInfo{selfPID: procDaemon, rootPID: procOwnRootA, childPID: procChild}

		// Operation lineage reap for A must veto child 610 despite stale registry A.
		var opChildSignals atomic.Int32
		runOperationLineageReap(opA, curInst, lineageReapOps{
			selfPID:   selfPID,
			termGrace: 5 * time.Millisecond,
			killGrace: 5 * time.Millisecond,
			snapshot:  func() ([]lineageProcessInfo, error) { return snapshot, nil },
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				p, ok := byPID[pid]
				return p, ok
			},
			probe: func(pid int, tok string) ProcessProbeStatus {
				if p, ok := byPID[pid]; ok && p.StartToken == tok {
					return ProbeAlive
				}
				return ProbeExited
			},
			registry:            func() []TrackedLineageEntry { return staleEntryOwnA },
			activeOps:           func() map[string]bool { return activeOps },
			isAlive:             isAlive,
			isProtectedResident: func(int, string, []int) bool { return false },
			killPID: func(pid int, _ syscall.Signal) error {
				if pid == childPID {
					opChildSignals.Add(1)
				}
				return nil
			},
		})
		if opChildSignals.Load() != 0 {
			t.Fatalf("ReapOperationLineage(A) signaled child 610 with preserved opB %d times", opChildSignals.Load())
		}

		if recheckDaemonLiveProcess(procChild, []lineageProcessInfo{procOwnRootA, procDaemon}, curInst, selfPID, selfPID, staleEntryOwnA, activeOps) {
			t.Fatal("recheckDaemonLiveProcess allowed child 610 with preserved opB")
		}
		if recheckStaleOrphanLiveProcess(procChild, nil, curInst, selfPID, selfPID, staleEntryDeadA, activeOps, isAlive) {
			t.Fatal("recheckStaleOrphanLiveProcess allowed child 610 with preserved opB")
		}
	})

	t.Run("duplicate_conflicting_op_tags_unconditionally_veto_even_with_stale_registry_A", func(t *testing.T) {
		for _, tc := range []struct {
			name    string
			entries []string
			wantOp  string
		}{
			{
				name:    "B_then_A",
				entries: []string{"LINGERX_OP_ID=B", "LINGERX_OP_ID=A"},
				wantOp:  opB,
			},
			{
				name:    "A_then_B",
				entries: []string{"LINGERX_OP_ID=A", "LINGERX_OP_ID=B"},
				wantOp:  opA,
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				env, envOK, conflict := parseRawEntries(tc.entries...)
				if envOK || !conflict {
					t.Fatalf("parseRawEntries(%v) = (env=%v, envOK=%v, conflict=%v), want envOK=false conflict=true", tc.entries, env, envOK, conflict)
				}
				if env[EnvOperationID] != tc.wantOp {
					t.Fatalf("env[LINGERX_OP_ID] = %q, want %q", env[EnvOperationID], tc.wantOp)
				}

				procChild := lineageProcessInfo{
					PID: childPID, PPID: rootPID, PGID: rootPID, StartToken: childTok, Name: "worker",
					Env:            env,
					EnvReadFailed:  !envOK,
					EnvTagConflict: conflict,
				}
				snapshot := []lineageProcessInfo{procDaemon, procOwnRootA, procChild}
				byPID := map[int]lineageProcessInfo{selfPID: procDaemon, rootPID: procOwnRootA, childPID: procChild}

				if recheckOperationLiveProcess(procChild, []lineageProcessInfo{procOwnRootA}, opA, curInst, selfPID, nil, staleEntryOwnA, isAlive) {
					t.Fatalf("recheckOperationLiveProcess(%s) failed to veto EnvTagConflict despite stale registry A", tc.name)
				}
				if recheckDaemonLiveProcess(procChild, []lineageProcessInfo{procOwnRootA}, curInst, selfPID, selfPID, staleEntryOwnA, nil) {
					t.Fatalf("recheckDaemonLiveProcess(%s) failed to veto EnvTagConflict despite stale registry A", tc.name)
				}
				if recheckStaleOrphanLiveProcess(procChild, nil, curInst, selfPID, selfPID, staleEntryDeadA, nil, isAlive) {
					t.Fatalf("recheckStaleOrphanLiveProcess(%s) failed to veto EnvTagConflict despite stale dead registry A", tc.name)
				}

				// Group ownership guard must also refuse to signal or group-kill on EnvTagConflict.
				regIdx := indexRegistryEntriesByIdentity(staleEntryOwnA)
				if !isProcessProtectedFromGroupOwner(
					procChild,
					[]lineageProcessInfo{procOwnRootA},
					[]int{rootPID},
					rootPID,
					rootTok,
					false,
					false,
					selfPID,
					map[int]bool{},
					opA,
					"",
					curInst,
					selfPID,
					true,
					nil,
					regIdx,
					func(int, string, []int) bool { return false },
				) {
					t.Fatalf("isProcessProtectedFromGroupOwner(%s) failed to protect EnvTagConflict child 610", tc.name)
				}

				var childSignals atomic.Int32
				runOperationLineageReap(opA, curInst, lineageReapOps{
					selfPID:   selfPID,
					termGrace: 5 * time.Millisecond,
					killGrace: 5 * time.Millisecond,
					snapshot:  func() ([]lineageProcessInfo, error) { return snapshot, nil },
					inspectPID: func(pid int) (lineageProcessInfo, bool) {
						p, ok := byPID[pid]
						return p, ok
					},
					probe: func(pid int, tok string) ProcessProbeStatus {
						if p, ok := byPID[pid]; ok && p.StartToken == tok {
							return ProbeAlive
						}
						return ProbeExited
					},
					registry:            func() []TrackedLineageEntry { return staleEntryOwnA },
					activeOps:           func() map[string]bool { return nil },
					isAlive:             isAlive,
					isProtectedResident: func(int, string, []int) bool { return false },
					killPID: func(pid int, _ syscall.Signal) error {
						if pid == childPID {
							childSignals.Add(1)
						}
						return nil
					},
				})
				if childSignals.Load() != 0 {
					t.Fatalf("ReapOperationLineage(%s) signaled EnvTagConflict child 610 %d times", tc.name, childSignals.Load())
				}
			})
		}
	})
}
