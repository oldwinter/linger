//go:build darwin || linux

package process

import (
	"strconv"
	"syscall"
	"testing"
	"time"
)

func TestOperationLineageCrossOpVetoOnStaleRegistryAndAncestor(t *testing.T) {
	const (
		selfPID  = 500
		instID   = "daemon-500-local"
		opA      = "op-A"
		opB      = "op-B"
		tokenA   = "1700001000.111111"
		tokenB   = "1700001001.222222"
		tokenC   = "1700001002.333333"
		tokenD   = "1700001003.444444"
		tokenSIP = "1700001004.555555"
	)

	daemonPIDStr := strconv.Itoa(selfPID)
	// Scenario:
	// - PID 601: legitimately belongs to op-A (parent).
	// - PID 602: same (PID, startToken) was previously registered under op-A,
	//   but live env now carries LINGERX_OP_ID=op-B (same daemon, active non-resident op B).
	// - PID 603: child of PID 601 (op-A ancestor), but live env carries LINGERX_OP_ID=op-B.
	// - PID 604: child of PID 603 with SIP-stripped env (empty); must NOT be absorbed under op-A.
	// - PID 605: SIP-stripped env (empty) with stale op-A registry entry, whose parent PID 602
	//   belongs to active op-B.
	snapshot := []lineageProcessInfo{
		{PID: selfPID, PPID: 1, StartToken: "1700000000.000001", Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
		{
			PID: 601, PPID: selfPID, StartToken: tokenA, Name: "worker-a",
			Env: map[string]string{
				EnvManaged:        "1",
				EnvDaemonInstance: instID,
				EnvDaemonPID:      daemonPIDStr,
				EnvOperationID:    opA,
			},
		},
		{
			PID: 602, PPID: selfPID, StartToken: tokenB, Name: "reused-worker",
			Env: map[string]string{
				EnvManaged:        "1",
				EnvDaemonInstance: instID,
				EnvDaemonPID:      daemonPIDStr,
				EnvOperationID:    opB,
			},
		},
		{
			PID: 603, PPID: 601, StartToken: tokenC, Name: "child-now-op-b",
			Env: map[string]string{
				EnvManaged:        "1",
				EnvDaemonInstance: instID,
				EnvDaemonPID:      daemonPIDStr,
				EnvOperationID:    opB,
			},
		},
		{
			PID: 604, PPID: 603, StartToken: tokenD, Name: "grandchild-under-op-b",
		},
		{
			PID: 605, PPID: 602, StartToken: tokenSIP, Name: "sleep",
		},
	}

	byPID := make(map[int]lineageProcessInfo, len(snapshot))
	for _, p := range snapshot {
		byPID[p.PID] = p
	}

	staleRegistry := []TrackedLineageEntry{
		{PID: 602, StartToken: tokenB, OperationID: opA, DaemonInstance: instID, DaemonPID: selfPID},
		{PID: 605, StartToken: tokenSIP, OperationID: opA, DaemonInstance: instID, DaemonPID: selfPID},
	}
	activeOps := map[string]bool{opB: true}
	isAlive := func(pid int, idx map[int]lineageProcessInfo) bool {
		_, ok := idx[pid]
		return ok || pid == selfPID
	}

	sel := selectOperationLineageTargetsWith(opA, instID, selfPID, staleRegistry, isAlive, activeOps)
	matched, skipped := sel(snapshot, byPID, map[int]bool{})

	if _, ok := matched[601]; !ok {
		t.Fatalf("expected PID 601 (op-A) to be matched, got %+v", matched)
	}
	for _, protectedPID := range []int{602, 603, 604, 605} {
		if _, leaked := matched[protectedPID]; leaked {
			t.Fatalf("PID %d transferred/under active op-B must be vetoed from op-A selection, matched=%+v", protectedPID, matched)
		}
	}
	if skipped < 2 {
		t.Fatalf("expected skipped >= 2 for vetoed op-A registry records, got %d", skipped)
	}

	// Verify recheckOperationLiveProcess directly rejects PID 602, 603, 604, 605 even with op-A ancestor / stale registry.
	if recheckOperationLiveProcess(byPID[602], nil, opA, instID, selfPID, activeOps, staleRegistry, isAlive) {
		t.Fatal("recheckOperationLiveProcess must veto PID 602 with live op-B env despite stale op-A registry")
	}
	if recheckOperationLiveProcess(byPID[603], []lineageProcessInfo{byPID[601]}, opA, instID, selfPID, activeOps, staleRegistry, isAlive) {
		t.Fatal("recheckOperationLiveProcess must veto PID 603 with live op-B env despite op-A parent")
	}
	if recheckOperationLiveProcess(byPID[604], []lineageProcessInfo{byPID[603], byPID[601]}, opA, instID, selfPID, activeOps, staleRegistry, isAlive) {
		t.Fatal("recheckOperationLiveProcess must veto PID 604 under active op-B parent despite op-A grandparent")
	}
	if recheckOperationLiveProcess(byPID[605], []lineageProcessInfo{byPID[602]}, opA, instID, selfPID, activeOps, staleRegistry, isAlive) {
		t.Fatal("recheckOperationLiveProcess must veto SIP-stripped PID 605 under active op-B parent despite stale op-A registry")
	}
}

func TestOperationLineageRevalidateAbortsSignalsOnLiveTransferToOtherActiveOp(t *testing.T) {
	const (
		selfPID = 500
		instID  = "daemon-500-local"
		opA     = "op-A"
		opB     = "op-B"
		tokenP  = "1700002000.123456"
	)
	daemonPIDStr := strconv.Itoa(selfPID)

	t.Run("transfer before SIGTERM aborts both SIGTERM and SIGKILL", func(t *testing.T) {
		transferred := false
		var signaled []syscall.Signal

		makeProc := func(op string) lineageProcessInfo {
			return lineageProcessInfo{
				PID: 710, PPID: selfPID, StartToken: tokenP, Name: "worker",
				Env: map[string]string{
					EnvManaged:        "1",
					EnvDaemonInstance: instID,
					EnvDaemonPID:      daemonPIDStr,
					EnvOperationID:    op,
				},
			}
		}

		staleRegistry := []TrackedLineageEntry{
			{PID: 710, StartToken: tokenP, OperationID: opA, DaemonInstance: instID, DaemonPID: selfPID},
		}

		ops := lineageReapOps{
			selfPID:   selfPID,
			termGrace: 10 * time.Millisecond,
			killGrace: 10 * time.Millisecond,
			snapshot: func() ([]lineageProcessInfo, error) {
				if transferred {
					return []lineageProcessInfo{makeProc(opB)}, nil
				}
				// Snapshot sees op-A, then process transfers to op-B before SIGTERM fires.
				transferred = true
				return []lineageProcessInfo{makeProc(opA)}, nil
			},
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				if pid == 710 {
					return makeProc(opB), true
				}
				return lineageProcessInfo{}, false
			},
			probe: func(pid int, startToken string) ProcessProbeStatus {
				if pid == 710 && startToken == tokenP {
					return ProbeAlive
				}
				return ProbeExited
			},
			activeOps: func() map[string]bool {
				return map[string]bool{opB: true}
			},
			registry: func() []TrackedLineageEntry {
				return staleRegistry
			},
			isAlive: func(pid int, _ map[int]lineageProcessInfo) bool {
				return pid == selfPID || pid == 710
			},
			signalProc: func(pid int, startToken string, sig syscall.Signal, revalidate func() bool) bool {
				if revalidate == nil || !revalidate() {
					return false
				}
				signaled = append(signaled, sig)
				return true
			},
		}

		report := runOperationLineageReap(opA, instID, ops)
		if len(signaled) != 0 {
			t.Fatalf("expected 0 signals after pre-SIGTERM transfer to op-B, got %v", signaled)
		}
		if report.Signaled != 0 || report.Killed != 0 {
			t.Fatalf("unexpected reap counts after veto: %+v", report)
		}
	})

	t.Run("transfer after SIGTERM aborts SIGKILL during live revalidation", func(t *testing.T) {
		transferredToB := false
		var signaled []syscall.Signal

		makeProc := func(op string) lineageProcessInfo {
			return lineageProcessInfo{
				PID: 720, PPID: selfPID, StartToken: tokenP, Name: "worker",
				Env: map[string]string{
					EnvManaged:        "1",
					EnvDaemonInstance: instID,
					EnvDaemonPID:      daemonPIDStr,
					EnvOperationID:    op,
				},
			}
		}

		staleRegistry := []TrackedLineageEntry{
			{PID: 720, StartToken: tokenP, OperationID: opA, DaemonInstance: instID, DaemonPID: selfPID},
		}

		ops := lineageReapOps{
			selfPID:   selfPID,
			termGrace: 5 * time.Millisecond,
			killGrace: 5 * time.Millisecond,
			snapshot: func() ([]lineageProcessInfo, error) {
				// Both initial scan and Round-2 rescan still observe op-A; transfer happens
				// right before SIGKILL revalidate runs.
				return []lineageProcessInfo{makeProc(opA)}, nil
			},
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				if pid != 720 {
					return lineageProcessInfo{}, false
				}
				if transferredToB {
					return makeProc(opB), true
				}
				return makeProc(opA), true
			},
			probe: func(pid int, startToken string) ProcessProbeStatus {
				if pid == 720 && startToken == tokenP {
					return ProbeAlive
				}
				return ProbeExited
			},
			activeOps: func() map[string]bool {
				if transferredToB {
					return map[string]bool{opB: true}
				}
				return nil
			},
			registry: func() []TrackedLineageEntry {
				return staleRegistry
			},
			isAlive: func(pid int, _ map[int]lineageProcessInfo) bool {
				return pid == selfPID || pid == 720
			},
			signalProc: func(pid int, startToken string, sig syscall.Signal, revalidate func() bool) bool {
				if sig == syscall.SIGKILL {
					transferredToB = true
				}
				if revalidate == nil || !revalidate() {
					return false
				}
				signaled = append(signaled, sig)
				return true
			},
		}

		report := runOperationLineageReap(opA, instID, ops)
		if len(signaled) != 1 || signaled[0] != syscall.SIGTERM {
			t.Fatalf("expected only SIGTERM before transfer and 0 SIGKILL after transfer, got %v", signaled)
		}
		if report.Killed != 0 {
			t.Fatalf("expected Killed==0 after pre-SIGKILL veto, got %+v", report)
		}
	})
}

func TestLineageRegistryPruneDeadRetainsSingleScanMissAndProbeUnknown(t *testing.T) {
	store := &lineageRegistryStore{
		dir:       t.TempDir(),
		loadedDir: "",
		entries:   make(map[string]lineageRegistryEntry),
	}
	now := time.Now().UTC()
	store.recordBatch([]lineageRegistryEntry{
		{PID: 910, StartToken: "1700030001.111111", OperationID: "op-1", DaemonInstance: "daemon-500", DaemonPID: 500, RecordedAt: now},
		{PID: 911, StartToken: "1700030002.222222", OperationID: "op-2", DaemonInstance: "daemon-500", DaemonPID: 500, RecordedAt: now},
		{PID: 912, StartToken: "1700030003.333333", OperationID: "op-3", DaemonInstance: "daemon-500", DaemonPID: 500, RecordedAt: now},
		{PID: 913, StartToken: "1700030004.444444", OperationID: "op-4", DaemonInstance: "daemon-500", DaemonPID: 500, RecordedAt: now},
	})

	// Single scan misses 910, 911, and 912, and observes PID 913 reused by a new StartToken.
	liveByPID := map[int]lineageProcessInfo{
		913: {PID: 913, StartToken: "1700039999.999999"},
	}
	probeStatus := map[int]ProcessProbeStatus{
		910: ProbeUnknown,
		911: ProbeAlive,
		912: ProbeExited,
	}
	probeFn := func(pid int, _ string) ProcessProbeStatus {
		return probeStatus[pid]
	}

	store.pruneDead(liveByPID, nil, probeFn)

	got := make(map[int]lineageRegistryEntry)
	for _, entry := range store.snapshotEntries() {
		got[entry.PID] = entry
	}
	if entry, ok := got[910]; !ok || entry.StartToken != "1700030001.111111" {
		t.Fatalf("expected PID 910 (single-scan miss + ProbeUnknown) to be retained with StartToken, got %+v", got)
	}
	if entry, ok := got[911]; !ok || entry.StartToken != "1700030002.222222" {
		t.Fatalf("expected PID 911 (single-scan miss + ProbeAlive) to be retained with StartToken, got %+v", got)
	}
	if _, exists := got[912]; exists {
		t.Fatalf("expected PID 912 (confirmed ProbeExited) to be pruned, got %+v", got)
	}
	if _, exists := got[913]; exists {
		t.Fatalf("expected PID 913 (confirmed PID reuse with different StartToken) to be pruned, got %+v", got)
	}

	// Once PID 910 is positively confirmed ProbeExited, it is pruned cleanly.
	probeStatus[910] = ProbeExited
	store.pruneDead(liveByPID, nil, probeFn)
	got = make(map[int]lineageRegistryEntry)
	for _, entry := range store.snapshotEntries() {
		got[entry.PID] = entry
	}
	if _, exists := got[910]; exists {
		t.Fatalf("expected PID 910 to be pruned after confirmed ProbeExited, got %+v", got)
	}
	if _, ok := got[911]; !ok {
		t.Fatalf("expected PID 911 (still ProbeAlive) to remain retained, got %+v", got)
	}
}
