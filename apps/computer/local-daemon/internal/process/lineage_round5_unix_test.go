//go:build darwin || linux

package process

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"
	"time"
)

func TestLineageSnapshotAndRecordBatchProtectUntaggedActiveOpB(t *testing.T) {
	const (
		selfPID  = 500
		instID   = "daemon-500-local"
		opA      = "op-A"
		opB      = "op-B"
		tokenA   = "1700040001.111111"
		tokenB1  = "1700040010.222222"
		tokenB2  = "1700040011.333333"
		tokenB3  = "1700040012.444444"
		tokenBPG = "1700040013.555555"
		opBPGID  = 620
	)
	daemonPIDStr := strconv.Itoa(selfPID)
	activeOps := map[string]bool{opB: true}
	store := &lineageRegistryStore{
		dir:         t.TempDir(),
		loadedDir:   "",
		entries:     make(map[string]lineageRegistryEntry),
		probeFn:     func(int, string) ProcessProbeStatus { return ProbeAlive },
		activeOpsFn: func() map[string]bool { return activeOps },
	}

	// Active op-B owns PID 610 (SIP-stripped / no LINGERX_OP_ID env) and PID 620
	// (PGID leader for op-B).
	store.recordBatch([]lineageRegistryEntry{
		{PID: 610, StartToken: tokenB1, OperationID: opB, DaemonInstance: instID, DaemonPID: selfPID},
		{PID: 620, StartToken: tokenBPG, OperationID: opB, DaemonInstance: instID, DaemonPID: selfPID},
	})

	// Process table where:
	// - PID 601 belongs to op-A.
	// - PID 610 is a child of 601 with NO LINGERX_OP_ID env, registered under active op-B.
	// - PID 611 is an untagged grandchild of 610 (inherits active op-B ancestry).
	// - PID 612 is an untagged child of 601 in active op-B's dedicated PGID 620.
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
		{PID: 611, PPID: 610, PGID: 601, StartToken: tokenB2, Name: "sleep"},
		{PID: 620, PPID: selfPID, PGID: opBPGID, StartToken: tokenBPG, Name: "worker-b"},
		{PID: 612, PPID: 601, PGID: opBPGID, StartToken: tokenB3, Name: "sleep"},
	}

	// Operation A runs ancestor descendant snapshot: it MUST NOT overwrite op-B's
	// ownership of PID 610 or absorb PID 611 / 612 / 620.
	snapshotLineageDescendantsFromSnapshot(601, tokenA, LineageTags{
		DaemonInstance: instID,
		DaemonPID:      selfPID,
		OperationID:    opA,
	}, selfPID, snapshot, store)

	// Direct recordBatch attempts to overwrite active op-B's entry with op-A or
	// empty OperationID MUST also be rejected.
	store.recordBatch([]lineageRegistryEntry{
		{PID: 610, StartToken: tokenB1, OperationID: opA, DaemonInstance: instID, DaemonPID: selfPID},
		{PID: 610, StartToken: tokenB1, OperationID: "", DaemonInstance: instID, DaemonPID: selfPID},
	})

	byPID := make(map[int]lineageRegistryEntry)
	for _, entry := range store.snapshotEntries() {
		byPID[entry.PID] = entry
	}
	if got, ok := byPID[601]; !ok || got.OperationID != opA {
		t.Fatalf("expected PID 601 recorded under %s, got %+v", opA, byPID)
	}
	if got, ok := byPID[610]; !ok || got.OperationID != opB {
		t.Fatalf("expected PID 610 to retain active %s ownership (must not be overwritten by %s), got %+v", opB, opA, got)
	}
	for _, forbiddenPID := range []int{611, 612} {
		if got, exists := byPID[forbiddenPID]; exists && got.OperationID == opA {
			t.Fatalf("PID %d under active %s must not be recorded under %s: %+v", forbiddenPID, opB, opA, got)
		}
	}

	// Reaping op-A using the persisted registry MUST signal only PID 601 and
	// send zero signals to active op-B's untagged processes (610, 611, 620).
	byPIDInfo := make(map[int]lineageProcessInfo, len(snapshot))
	for _, p := range snapshot {
		byPIDInfo[p.PID] = p
	}
	signaledPIDs := make(map[int]int)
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
			if p, ok := byPIDInfo[pid]; ok && p.StartToken == startToken {
				if signaledPIDs[pid] > 0 {
					return ProbeExited
				}
				return ProbeAlive
			}
			return ProbeExited
		},
		activeOps: func() map[string]bool { return activeOps },
		registry:  func() []TrackedLineageEntry { return registryEntriesAsTracked(store.snapshotEntries()) },
		isAlive: func(pid int, _ map[int]lineageProcessInfo) bool {
			_, ok := byPIDInfo[pid]
			return ok
		},
		signalProc: func(pid int, _ string, _ syscall.Signal, revalidate func() bool) bool {
			if revalidate == nil || !revalidate() {
				return false
			}
			signaledPIDs[pid]++
			return true
		},
	}

	_ = runOperationLineageReap(opA, instID, ops)
	if signaledPIDs[601] == 0 {
		t.Fatalf("expected PID 601 (op-A) to be signaled, signaled=%+v", signaledPIDs)
	}
	for _, protectedPID := range []int{610, 611, 620} {
		if signaledPIDs[protectedPID] != 0 {
			t.Fatalf("active op-B process PID %d must receive 0 signals when reaping %s, signaled=%+v", protectedPID, opA, signaledPIDs)
		}
	}
}

func TestLineageRegistryTTLAndCapacityPruneOnlyConfirmedExited(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC()
	expired := now.Add(-(lineageRegistryMaxAge + 24*time.Hour))

	probeStatus := map[int]ProcessProbeStatus{
		901: ProbeAlive,
		902: ProbeUnknown,
		903: ProbeExited,
		904: ProbeAlive,
		905: ProbeUnknown,
		906: ProbeAlive,
	}
	probeFn := func(pid int, _ string) ProcessProbeStatus {
		if status, ok := probeStatus[pid]; ok {
			return status
		}
		return ProbeUnknown
	}

	// Seed disk file with three TTL-expired entries: Alive, Unknown, Exited.
	initialDisk := []lineageRegistryEntry{
		{PID: 901, StartToken: "tok-901", OperationID: "op-901", DaemonInstance: "d-1", DaemonPID: 500, RecordedAt: expired},
		{PID: 902, StartToken: "tok-902", OperationID: "op-902", DaemonInstance: "d-1", DaemonPID: 500, RecordedAt: expired},
		{PID: 903, StartToken: "tok-903", OperationID: "op-903", DaemonInstance: "d-1", DaemonPID: 500, RecordedAt: expired},
	}
	raw, err := json.Marshal(initialDisk)
	if err != nil {
		t.Fatalf("marshal initial disk entries: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, lineageRegistryFileName), raw, 0o600); err != nil {
		t.Fatalf("write initial registry: %v", err)
	}

	store := &lineageRegistryStore{
		dir:        dir,
		entries:    make(map[string]lineageRegistryEntry),
		probeFn:    probeFn,
		maxEntries: 3,
	}
	loaded := make(map[int]lineageRegistryEntry)
	for _, entry := range store.snapshotEntries() {
		loaded[entry.PID] = entry
	}
	if _, ok := loaded[901]; !ok {
		t.Fatalf("expired ProbeAlive entry 901 must survive loadLocked, got %+v", loaded)
	}
	if _, ok := loaded[902]; !ok {
		t.Fatalf("expired ProbeUnknown entry 902 must survive loadLocked, got %+v", loaded)
	}
	if _, exists := loaded[903]; exists {
		t.Fatalf("expired ProbeExited entry 903 should be dropped on loadLocked, got %+v", loaded)
	}

	// Re-insert 903 directly into memory so the table reaches capacity (3 entries)
	// with mixed ProbeAlive, ProbeUnknown, and ProbeExited entries, then add
	// 904, 905, 906 exceeding maxEntries=3.
	store.mu.Lock()
	store.entries[lineageEntryKey(903, "tok-903")] = initialDisk[2]
	store.mu.Unlock()

	store.recordBatch([]lineageRegistryEntry{
		{PID: 904, StartToken: "tok-904", OperationID: "op-904", DaemonInstance: "d-1", DaemonPID: 500, RecordedAt: now},
		{PID: 905, StartToken: "tok-905", OperationID: "op-905", DaemonInstance: "d-1", DaemonPID: 500, RecordedAt: now},
		{PID: 906, StartToken: "tok-906", OperationID: "op-906", DaemonInstance: "d-1", DaemonPID: 500, RecordedAt: now},
	})

	got := make(map[int]lineageRegistryEntry)
	for _, entry := range store.snapshotEntries() {
		got[entry.PID] = entry
	}
	if _, exists := got[903]; exists {
		t.Fatalf("ProbeExited entry 903 must be removed on capacity/persist prune, got %+v", got)
	}
	for _, mustKeep := range []int{901, 902, 904, 905, 906} {
		if _, ok := got[mustKeep]; !ok {
			t.Fatalf("unconfirmed/alive entry %d must NEVER be evicted by TTL or capacity prune, got %+v", mustKeep, got)
		}
	}

	// Reload from disk into a fresh store to verify persistLocked also kept
	// expired ProbeAlive (901) and ProbeUnknown (902) entries.
	reloadedStore := &lineageRegistryStore{
		dir:        dir,
		entries:    make(map[string]lineageRegistryEntry),
		probeFn:    probeFn,
		maxEntries: 3,
	}
	reloaded := make(map[int]lineageRegistryEntry)
	for _, entry := range reloadedStore.snapshotEntries() {
		reloaded[entry.PID] = entry
	}
	for _, mustKeep := range []int{901, 902, 904, 905, 906} {
		if _, ok := reloaded[mustKeep]; !ok {
			t.Fatalf("reloaded store missing entry %d after persistLocked, got %+v", mustKeep, reloaded)
		}
	}

	// Once 902 transitions to ProbeExited, a subsequent insert at capacity
	// prunes 902 while keeping 901 (ProbeAlive).
	probeStatus[902] = ProbeExited
	reloadedStore.recordBatch([]lineageRegistryEntry{
		{PID: 907, StartToken: "tok-907", OperationID: "op-907", DaemonInstance: "d-1", DaemonPID: 500, RecordedAt: now},
	})
	final := make(map[int]lineageRegistryEntry)
	for _, entry := range reloadedStore.snapshotEntries() {
		final[entry.PID] = entry
	}
	if _, exists := final[902]; exists {
		t.Fatalf("expected 902 to be pruned once confirmed ProbeExited, got %+v", final)
	}
	if _, ok := final[901]; !ok {
		t.Fatalf("expected 901 (ProbeAlive) to remain retained, got %+v", final)
	}
}
