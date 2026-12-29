//go:build darwin || linux

package process

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func TestLineageRecordBatchLiveActiveOpRaceInterleaving(t *testing.T) {
	const (
		selfPID = 500
		instID  = "daemon-500-race"
		opA     = "op-A"
		opB     = "op-B"
		tokenA  = "1700060001.111111"
		tokenB1 = "1700060010.222222"
		tokenB2 = "1700060011.333333"
	)

	var activeMu sync.Mutex
	activeSet := map[string]bool{}
	setOpActive := func(op string, active bool) {
		activeMu.Lock()
		if active {
			activeSet[op] = true
		} else {
			delete(activeSet, op)
		}
		activeMu.Unlock()
	}
	liveActiveOps := func() map[string]bool {
		activeMu.Lock()
		defer activeMu.Unlock()
		out := make(map[string]bool, len(activeSet))
		for k, v := range activeSet {
			out[k] = v
		}
		return out
	}

	pausedA := make(chan struct{})
	resumeA := make(chan struct{})
	var hookedA atomic.Bool

	store := &lineageRegistryStore{
		dir:         t.TempDir(),
		entries:     make(map[string]lineageRegistryEntry),
		probeFn:     func(int, string) ProcessProbeStatus { return ProbeAlive },
		activeOpsFn: liveActiveOps,
	}
	store.beforeLockHook = func() {
		if hookedA.CompareAndSwap(false, true) {
			close(pausedA)
			<-resumeA
		}
	}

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
		// Untagged child + grandchild (B has NOT activated or registered yet when A snapshots).
		{PID: 610, PPID: 601, PGID: 601, StartToken: tokenB1, Name: "sleep"},
		{PID: 611, PPID: 610, PGID: 601, StartToken: tokenB2, Name: "sleep"},
	}

	// Goroutine A starts snapshotting while B is NOT yet active and pauses
	// right before acquiring store.mu in recordBatch.
	doneA := make(chan struct{})
	go func() {
		defer close(doneA)
		snapshotLineageDescendantsFromSnapshot(601, tokenA, LineageTags{
			DaemonInstance: instID,
			DaemonPID:      selfPID,
			OperationID:    opA,
		}, selfPID, snapshot, store)
	}()

	<-pausedA

	// While A is paused before store.mu: B activates in activeOperations FIRST,
	// then registers untagged PID 610 under op-B in the lineage registry.
	setOpActive(opB, true)
	store.recordBatch([]lineageRegistryEntry{
		{PID: 610, StartToken: tokenB1, OperationID: opB, DaemonInstance: instID, DaemonPID: selfPID},
	})

	// Resume A so it enters store.mu with its pre-B batch containing 601, 610, 611.
	close(resumeA)
	<-doneA

	byPID := make(map[int]lineageRegistryEntry)
	for _, entry := range store.snapshotEntries() {
		byPID[entry.PID] = entry
	}
	if got, ok := byPID[601]; !ok || got.OperationID != opA {
		t.Fatalf("expected PID 601 recorded under %s, got %+v", opA, byPID)
	}
	if got, ok := byPID[610]; !ok || got.OperationID != opB {
		t.Fatalf("TOCTOU overwrite: expected PID 610 to retain active %s, got %+v", opB, got)
	}
	if got, exists := byPID[611]; exists && got.OperationID == opA {
		t.Fatalf("TOCTOU descendant absorption: expected PID 611 (child of active %s PID 610) not recorded under %s, got %+v", opB, opA, got)
	}
}

func TestLineageReapPreSignalReadsRegistryBeforeActiveOps(t *testing.T) {
	const (
		selfPID = 500
		instID  = "daemon-500-reap-race"
		opA     = "op-A"
		opB     = "op-B"
		tokenA  = "1700060101.111111"
		tokenB1 = "1700060110.222222"
	)

	var stateMu sync.Mutex
	activeSet := map[string]bool{}
	store := &lineageRegistryStore{
		dir:     t.TempDir(),
		entries: make(map[string]lineageRegistryEntry),
		probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
		activeOpsFn: func() map[string]bool {
			stateMu.Lock()
			defer stateMu.Unlock()
			out := make(map[string]bool, len(activeSet))
			for k, v := range activeSet {
				out[k] = v
			}
			return out
		},
	}

	// Initially PID 610 is an untagged process recorded under op-A (before op-B takes over).
	store.recordBatch([]lineageRegistryEntry{
		{PID: 610, StartToken: tokenB1, OperationID: opA, DaemonInstance: instID, DaemonPID: selfPID},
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
		{PID: 610, PPID: 601, PGID: 601, StartToken: tokenB1, Name: "sleep"},
	}
	byPIDInfo := make(map[int]lineageProcessInfo, len(snapshot))
	for _, p := range snapshot {
		byPIDInfo[p.PID] = p
	}

	// Interleave: on the pre-signal revalidation registry read (2nd call after
	// initial selection), B activates in activeSet and records 610 -> opB right
	// before registry returns. Because recheckLive reads registry BEFORE activeOps,
	// activeOps MUST see opB active and veto signaling PID 610.
	var regCalls atomic.Int32
	signaledPIDs := make(map[int]int)
	var sigMu sync.Mutex
	ops := lineageReapOps{
		selfPID:   selfPID,
		termGrace: 5 * time.Millisecond,
		killGrace: 5 * time.Millisecond,
		snapshot:  func() ([]lineageProcessInfo, error) { return snapshot, nil },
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
		registry: func() []TrackedLineageEntry {
			if regCalls.Add(1) == 2 {
				// B activates first, then claims PID 610 in the lineage registry.
				stateMu.Lock()
				activeSet[opB] = true
				stateMu.Unlock()
				store.recordBatch([]lineageRegistryEntry{
					{PID: 610, StartToken: tokenB1, OperationID: opB, DaemonInstance: instID, DaemonPID: selfPID},
				})
			}
			return registryEntriesAsTracked(store.snapshotEntries())
		},
		activeOps: func() map[string]bool {
			stateMu.Lock()
			defer stateMu.Unlock()
			out := make(map[string]bool, len(activeSet))
			for k, v := range activeSet {
				out[k] = v
			}
			return out
		},
		isAlive: func(pid int, _ map[int]lineageProcessInfo) bool {
			_, ok := byPIDInfo[pid]
			return ok
		},
		signalProc: func(pid int, _ string, _ syscall.Signal, revalidate func() bool) bool {
			if revalidate == nil || !revalidate() {
				return false
			}
			sigMu.Lock()
			signaledPIDs[pid]++
			sigMu.Unlock()
			return true
		},
	}

	_ = runOperationLineageReap(opA, instID, ops)
	sigMu.Lock()
	defer sigMu.Unlock()
	if signaledPIDs[601] == 0 {
		t.Fatalf("expected PID 601 (op-A) to be signaled, signaled=%+v", signaledPIDs)
	}
	if signaledPIDs[610] != 0 {
		t.Fatalf("TOCTOU kill: PID 610 claimed by newly active %s must receive 0 signals, signaled=%+v", opB, signaledPIDs)
	}
}

func TestOwnershipSignalSharedPGIDNeverSignalsGroupOrActiveOpB(t *testing.T) {
	const (
		selfPID  = 500
		instID   = "daemon-500-pgid"
		opA      = "op-A"
		opB      = "op-B"
		sharedPG = 601
	)
	daemonPIDStr := strconv.Itoa(selfPID)

	baseSnapshot := []lineageProcessInfo{
		{PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "1700000000.000001", Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
		{
			PID: 601, PPID: selfPID, PGID: sharedPG, StartToken: "tok-601", Name: "worker-a",
			Env: map[string]string{
				EnvManaged:        "1",
				EnvDaemonInstance: instID,
				EnvDaemonPID:      daemonPIDStr,
				EnvOperationID:    opA,
			},
		},
		{PID: 602, PPID: 601, PGID: sharedPG, StartToken: "tok-602", Name: "child-a"},
		// Active op-B processes sharing PGID 601 without LINGERX_OP_ID env.
		{PID: 610, PPID: 601, PGID: sharedPG, StartToken: "tok-610", Name: "sleep"},
		{PID: 611, PPID: 610, PGID: sharedPG, StartToken: "tok-611", Name: "sleep"},
	}

	var mu sync.Mutex
	alive := map[int]lineageProcessInfo{}
	for _, p := range baseSnapshot {
		alive[p.PID] = p
	}
	groupKills := 0
	signaledPIDs := map[int][]syscall.Signal{}
	var snapErr error

	currentSnapshot := func() ([]lineageProcessInfo, error) {
		mu.Lock()
		defer mu.Unlock()
		if snapErr != nil {
			return nil, snapErr
		}
		out := make([]lineageProcessInfo, 0, len(alive))
		for _, p := range alive {
			out = append(out, p)
		}
		return out, nil
	}

	groupSignalOpsMu.Lock()
	prevOverride := groupSignalOpsOverride
	groupSignalOpsOverride = func() groupSignalOps {
		return groupSignalOps{
			selfPID:  selfPID,
			snapshot: currentSnapshot,
			inspectPID: func(pid int) (lineageProcessInfo, bool) {
				mu.Lock()
				defer mu.Unlock()
				p, ok := alive[pid]
				return p, ok
			},
			probe: func(pid int, startToken string) ProcessProbeStatus {
				mu.Lock()
				defer mu.Unlock()
				if p, ok := alive[pid]; ok && p.StartToken == startToken {
					return ProbeAlive
				}
				return ProbeExited
			},
			liveResidentPIDs: func() []int { return nil },
			registry: func() []TrackedLineageEntry {
				return []TrackedLineageEntry{
					{PID: 601, StartToken: "tok-601", OperationID: opA, DaemonInstance: instID, DaemonPID: selfPID},
					{PID: 610, StartToken: "tok-610", OperationID: opB, DaemonInstance: instID, DaemonPID: selfPID},
				}
			},
			activeOps: func() map[string]bool {
				return map[string]bool{opB: true}
			},
			isProtectedResident: func(int, string, []int) bool { return false },
			killGroup: func(pgid int, sig syscall.Signal) error {
				mu.Lock()
				groupKills++
				mu.Unlock()
				return nil
			},
			probeGroup: func(pgid int) error {
				mu.Lock()
				defer mu.Unlock()
				for _, p := range alive {
					if p.PGID == pgid {
						return nil
					}
				}
				return syscall.ESRCH
			},
			signalProc: func(pid int, _ string, sig syscall.Signal, revalidate func() bool) bool {
				if revalidate == nil || !revalidate() {
					return false
				}
				mu.Lock()
				signaledPIDs[pid] = append(signaledPIDs[pid], sig)
				if sig == syscall.SIGKILL {
					delete(alive, pid)
				}
				mu.Unlock()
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
		resource:         platformResource{group: sharedPG},
		started:          true,
		lineageTracked:   true,
		lineageRootPID:   601,
		lineageRootToken: "tok-601",
		lineageTags: LineageTags{
			DaemonInstance: instID,
			DaemonPID:      selfPID,
			OperationID:    opA,
		},
	}
	launches.Store(cmd, lease)
	t.Cleanup(func() { launches.Delete(cmd) })

	if err := Signal(cmd, syscall.SIGTERM); err != nil {
		t.Fatalf("Signal(SIGTERM): %v", err)
	}
	if err := Signal(cmd, syscall.SIGKILL); err != nil {
		t.Fatalf("Signal(SIGKILL): %v", err)
	}

	mu.Lock()
	gotGroupKills := groupKills
	got601 := len(signaledPIDs[601])
	got602 := len(signaledPIDs[602])
	got610 := len(signaledPIDs[610])
	got611 := len(signaledPIDs[611])
	mu.Unlock()

	if gotGroupKills != 0 {
		t.Fatalf("shared PGID %d must NEVER receive whole-group -pgid signal, got %d group kills", sharedPG, gotGroupKills)
	}
	if got610 != 0 || got611 != 0 {
		t.Fatalf("active op-B processes in shared PGID must receive 0 signals, got 610=%d 611=%d", got610, got611)
	}
	if got601 == 0 || got602 == 0 {
		t.Fatalf("expected op-A processes 601 and 602 to be signaled, got 601=%d 602=%d", got601, got602)
	}
	// With op-A's processes exited and only active op-B (610, 611) left in PGID 601,
	// WaitEmpty must treat op-A's ownership as cleaned up rather than timing out.
	if !WaitEmpty(cmd, 200*time.Millisecond) {
		t.Fatal("expected WaitEmpty to return true once all op-A processes exited and only protected op-B remained in PGID")
	}

	// Sub-case: process table enumeration fails -> cannot prove exclusivity ->
	// MUST NOT call -pgid, falls back to safe per-PID signaling for 601 only.
	mu.Lock()
	alive[601] = baseSnapshot[1]
	signaledPIDs = map[int][]syscall.Signal{}
	groupKills = 0
	snapErr = errors.New("sysctl failed")
	mu.Unlock()

	if err := Signal(cmd, syscall.SIGTERM); err != nil {
		t.Fatalf("Signal(SIGTERM) under snapshot error: %v", err)
	}
	mu.Lock()
	if groupKills != 0 {
		t.Fatalf("snapshot error must NEVER trigger whole-group -pgid signal, got %d", groupKills)
	}
	if len(signaledPIDs[610]) != 0 || len(signaledPIDs[611]) != 0 {
		t.Fatalf("snapshot error fallback must not signal active op-B, got %+v", signaledPIDs)
	}
	if len(signaledPIDs[601]) == 0 {
		t.Fatalf("snapshot error fallback must still safely signal op-A root 601, got %+v", signaledPIDs)
	}

	// Sub-case: exclusive PGID (only op-A PID 601 present) -> whole-group -pgid
	// signal IS permitted and used.
	snapErr = nil
	delete(alive, 610)
	delete(alive, 611)
	delete(alive, 602)
	groupKills = 0
	mu.Unlock()

	if err := Signal(cmd, syscall.SIGTERM); err != nil {
		t.Fatalf("Signal(SIGTERM) on exclusive PGID: %v", err)
	}
	mu.Lock()
	if groupKills != 1 {
		t.Fatalf("expected exclusive PGID to use whole-group -pgid signal once, got %d", groupKills)
	}
	mu.Unlock()
}

func TestOwnershipRunCancelRealProcessesPreservesSharedPGIDActiveOpB(t *testing.T) {
	// Real OS-level verification through ownership.Run cancellation:
	// Leader (op-A, PGID = leaderPID) spawns child B1 and grandchild B2 in the
	// same PGID; B1 is registered under active op-B in the lineage registry.
	// Cancelling op-A's context through process.Run MUST terminate leader while
	// keeping B1 and B2 alive.
	tmpDir := t.TempDir()
	readyFile := filepath.Join(tmpDir, "pids.txt")

	prevDir := func() string {
		lineageRegistry.mu.Lock()
		defer lineageRegistry.mu.Unlock()
		return lineageRegistry.dir
	}()
	SetLineageRegistryDir(tmpDir)
	t.Cleanup(func() { SetLineageRegistryDir(prevDir) })

	const opA = "op-real-pgid-A"
	const opB = "op-real-pgid-B"
	SetActiveOperationsProvider(func() map[string]bool {
		return map[string]bool{opB: true}
	})
	t.Cleanup(func() { SetActiveOperationsProvider(nil) })

	script := fmt.Sprintf(`
sleep 60 &
b1=$!
(sleep 60 & echo "$b1 $!" > %q; wait) &
wait
`, readyFile)
	cmd := exec.Command("/bin/sh", "-c", script)
	envMap := map[string]string{}
	for _, kv := range os.Environ() {
		if k, v, ok := strings.Cut(kv, "="); ok {
			envMap[k] = v
		}
	}
	envMap = InjectLineageEnv(envMap, LineageTags{
		DaemonInstance: CurrentDaemonInstanceID(),
		DaemonPID:      os.Getpid(),
		OperationID:    opA,
	})
	cmd.Env = make([]string, 0, len(envMap))
	for k, v := range envMap {
		cmd.Env = append(cmd.Env, k+"="+v)
	}

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, cmd, 100*time.Millisecond)
	}()

	var b1PID, b2PID int
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		raw, err := os.ReadFile(readyFile)
		if err == nil {
			fields := strings.Fields(string(raw))
			if len(fields) == 2 {
				p1, err1 := strconv.Atoi(fields[0])
				p2, err2 := strconv.Atoi(fields[1])
				if err1 == nil && err2 == nil && p1 > 1 && p2 > 1 {
					b1PID, b2PID = p1, p2
					break
				}
			}
		}
		select {
		case err := <-done:
			t.Fatalf("command exited before spawning B1/B2: %v", err)
		default:
		}
		time.Sleep(15 * time.Millisecond)
	}
	if b1PID <= 1 || b2PID <= 1 {
		t.Fatal("timed out waiting for B1 and B2 PIDs")
	}

	// Register B1 and B2 under active op-B in the lineage registry.
	b1Info, ok1 := inspectLiveLineageProcess(b1PID)
	b2Info, ok2 := inspectLiveLineageProcess(b2PID)
	if !ok1 || !ok2 || b1Info.StartToken == "" || b2Info.StartToken == "" {
		t.Fatalf("failed to inspect live B1(%d)/B2(%d): ok1=%v ok2=%v", b1PID, b2PID, ok1, ok2)
	}
	// The private receipt names both children, but the leader may already
	// have been reaped by the time cleanup runs. Pin identities while live.
	leader, ok := inspectLiveLineageProcess(b1Info.PPID)
	if !ok || leader.PPID != os.Getpid() || leader.PGID != leader.PID || b1Info.PGID != leader.PID || b2Info.PGID != leader.PID {
		t.Fatal("unconfirmed test process group")
	}
	t.Cleanup(func() {
		_, _ = signalVerifiedLineageProcessAtomic(b1PID, b1Info.StartToken, syscall.SIGKILL, nil)
		_, _ = signalVerifiedLineageProcessAtomic(b2PID, b2Info.StartToken, syscall.SIGKILL, nil)
	})
	lineageRegistry.recordBatch([]lineageRegistryEntry{
		{PID: b1PID, StartToken: b1Info.StartToken, OperationID: opB, DaemonInstance: CurrentDaemonInstanceID(), DaemonPID: os.Getpid()},
		{PID: b2PID, StartToken: b2Info.StartToken, OperationID: opB, DaemonInstance: CurrentDaemonInstanceID(), DaemonPID: os.Getpid()},
	})

	// Cancel op-A through real process.Run -> ownership.Signal -> ownership.WaitEmpty.
	cancel()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("process.Run did not return after cancellation in shared PGID")
	}

	// Verify B1 and B2 are STILL ALIVE (zero -pgid collateral damage).
	if probeProcessIdentity(b1PID, b1Info.StartToken) != ProbeAlive {
		t.Fatalf("active op-B process B1 (PID %d) was killed when op-A cancelled", b1PID)
	}
	if probeProcessIdentity(b2PID, b2Info.StartToken) != ProbeAlive {
		t.Fatalf("active op-B process B2 (PID %d) was killed when op-A cancelled", b2PID)
	}
}

func TestOwnershipSignalAllowsResidentSelfStopAndProtectsOtherResidentInSharedPGID(t *testing.T) {
	const (
		daemonPID    = 500
		residentPID  = 701
		residentKid  = 702
		toolRootPID  = 801
		otherResPID  = 700
		otherResKid  = 703
		opA          = "op-resident-A"
		daemonInstID = "inst-resident-self"
	)

	// Sub-case 1: A live resident (PID 701) explicitly stops itself via
	// signalOwnedGroupWith. Its own PID/op resident registration must NOT veto
	// SIGTERM on 701 or its non-resident child 702.
	var groupKills int
	signaled := map[int][]syscall.Signal{}
	residentSelfChecker := func(pid int, opID string, ancestorPIDs []int) bool {
		if pid == residentPID || opID == opA {
			return true
		}
		for _, anc := range ancestorPIDs {
			if anc == residentPID {
				return true
			}
		}
		return false
	}
	opsSelf := groupSignalOps{
		selfPID: daemonPID,
		snapshot: func() ([]lineageProcessInfo, error) {
			return []lineageProcessInfo{
				{PID: daemonPID, PPID: 1, PGID: daemonPID, StartToken: "tok-d", Name: "linger-computer-daemon"},
				{PID: residentPID, PPID: daemonPID, PGID: residentPID, StartToken: "tok-701", Name: "claude"},
				{PID: residentKid, PPID: residentPID, PGID: residentPID, StartToken: "tok-702", Name: "node"},
			}, nil
		},
		registry:            func() []TrackedLineageEntry { return nil },
		activeOps:           func() map[string]bool { return map[string]bool{opA: true} },
		isProtectedResident: residentSelfChecker,
		killGroup: func(pgid int, sig syscall.Signal) error {
			groupKills++
			return nil
		},
		signalProc: func(pid int, _ string, sig syscall.Signal, revalidate func() bool) bool {
			if revalidate != nil && !revalidate() {
				return false
			}
			signaled[pid] = append(signaled[pid], sig)
			return true
		},
	}
	if err := signalOwnedGroupWith(residentPID, syscall.SIGTERM, residentPID, "tok-701", false, LineageTags{}, opsSelf); err != nil {
		t.Fatalf("resident self-stop failed: %v", err)
	}
	if groupKills != 1 {
		t.Fatalf("expected resident self-stop to send SIGTERM to its exclusive PGID once, got groupKills=%d signaled=%+v", groupKills, signaled)
	}

	// Sub-case 2: Operation A cancels its own tool process (PID 801) while
	// Operation A has a SEPARATE live resident (PID 700, ConsumerOpID=op-A)
	// sharing PGID 801 (along with resident child 703).
	// Whole-group -801 must be forbidden; 700 and 703 must receive 0 signals;
	// tool root 801 must still be signaled per-PID despite ConsumerOpID==op-A.
	groupKills = 0
	signaled = map[int][]syscall.Signal{}
	envA := map[string]string{
		EnvDaemonInstance: daemonInstID,
		EnvDaemonPID:      strconv.Itoa(daemonPID),
		EnvOperationID:    opA,
	}
	sharedProcs := map[int]lineageProcessInfo{
		daemonPID:   {PID: daemonPID, PPID: 1, PGID: daemonPID, StartToken: "tok-d", Name: "linger-computer-daemon"},
		toolRootPID: {PID: toolRootPID, PPID: daemonPID, PGID: toolRootPID, StartToken: "tok-801", Name: "sh", Env: envA},
		otherResPID: {PID: otherResPID, PPID: daemonPID, PGID: toolRootPID, StartToken: "tok-700", Name: "claude", Env: envA},
		otherResKid: {PID: otherResKid, PPID: otherResPID, PGID: toolRootPID, StartToken: "tok-703", Name: "mcp", Env: envA},
	}
	otherResChecker := func(pid int, opID string, ancestorPIDs []int) bool {
		if pid == otherResPID || opID == opA {
			return true
		}
		for _, anc := range ancestorPIDs {
			if anc == otherResPID {
				return true
			}
		}
		return false
	}
	opsShared := groupSignalOps{
		selfPID: daemonPID,
		snapshot: func() ([]lineageProcessInfo, error) {
			out := make([]lineageProcessInfo, 0, len(sharedProcs))
			for _, p := range sharedProcs {
				out = append(out, p)
			}
			return out, nil
		},
		inspectPID: func(pid int) (lineageProcessInfo, bool) {
			p, ok := sharedProcs[pid]
			return p, ok
		},
		registry:            func() []TrackedLineageEntry { return nil },
		activeOps:           func() map[string]bool { return map[string]bool{opA: true} },
		isProtectedResident: otherResChecker,
		killGroup: func(pgid int, sig syscall.Signal) error {
			groupKills++
			return nil
		},
		signalProc: func(pid int, _ string, sig syscall.Signal, revalidate func() bool) bool {
			if revalidate != nil && !revalidate() {
				return false
			}
			signaled[pid] = append(signaled[pid], sig)
			return true
		},
	}
	tagsA := LineageTags{DaemonInstance: daemonInstID, DaemonPID: daemonPID, OperationID: opA}
	if err := signalOwnedGroupWith(toolRootPID, syscall.SIGTERM, toolRootPID, "tok-801", true, tagsA, opsShared); err != nil {
		t.Fatalf("shared-PGID tool cancel failed: %v", err)
	}
	if groupKills != 0 {
		t.Fatalf("shared PGID containing separate live resident must NEVER receive -pgid signal, got %d", groupKills)
	}
	if len(signaled[otherResPID]) != 0 || len(signaled[otherResKid]) != 0 {
		t.Fatalf("separate live resident 700 and child 703 must receive 0 signals, got %+v", signaled)
	}
	if len(signaled[toolRootPID]) != 1 {
		t.Fatalf("tool root 801 must still be signaled once per-PID despite same-op resident, got %+v", signaled)
	}
}
