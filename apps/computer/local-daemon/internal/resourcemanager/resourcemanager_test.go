package resourcemanager

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	localproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	hosttelemetry "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
)

func fixedHostMemory(pressure string, totalGB, availGB, swapGB int64) func() hosttelemetry.HostMemorySnapshot {
	const gib int64 = 1 << 30
	return func() hosttelemetry.HostMemorySnapshot {
		return hosttelemetry.HostMemorySnapshot{
			Pressure:          pressure,
			RAMTotalBytes:     totalGB * gib,
			RAMAvailableBytes: availGB * gib,
			SwapUsedBytes:     swapGB * gib,
			HasPressure:       true,
			HasRAMTotal:       true,
			HasRAMAvailable:   true,
			HasSwap:           true,
		}
	}
}

func TestHealthNeverScansProcessTable(t *testing.T) {
	var scanCalls atomic.Int32
	svc := NewService(Dependencies{
		StateDirectory:   t.TempDir(),
		DaemonPID:        500,
		DaemonInstanceID: "daemon-500-live",
		SampleHostMemory: fixedHostMemory("normal", 24, 10, 1),
		SampleHostExtras: func() hostExtras {
			return hostExtras{SwapTotalBytes: 8 << 30, CompressedBytes: 2 << 30, LoadAvg: [3]float64{1.2, 1.5, 1.8}, CPUCores: 10}
		},
		ActiveOperations: func() []ActiveOperation {
			return []ActiveOperation{{OperationID: "op-1", AgentID: "agent-alpha", RuntimeType: "codex"}}
		},
		ParkedResidentCount: func() int { return 2 },
		LoadedModels: func() []LoadedModel {
			return []LoadedModel{{ModelID: "qwen3-8b", Name: "Qwen3 8B", Kind: "llm", MemoryBytes: 4 << 30, State: "loaded", CanUnload: true}}
		},
		ScanHostProcesses: func() ([]rawOSProcess, error) {
			scanCalls.Add(1)
			return nil, nil
		},
	})

	health := svc.Health()
	if scanCalls.Load() != 0 {
		t.Fatalf("Health() scanned process table %d times, want 0", scanCalls.Load())
	}
	if health.HostMemoryPressure != "normal" {
		t.Fatalf("pressure = %q, want normal", health.HostMemoryPressure)
	}
	if health.ActiveOperationsCount != 1 || health.ParkedResidentsCount != 2 || health.LoadedModelsCount != 1 {
		t.Fatalf("unexpected counts: %+v", health)
	}
	if health.ReclaimableEstimateBytes != 4<<30 {
		t.Fatalf("reclaimable = %d, want %d", health.ReclaimableEstimateBytes, int64(4<<30))
	}
}

func TestFourTierAttributionAndStrictIsolation(t *testing.T) {
	stateDir := t.TempDir()
	worktreeDir := filepath.Join(stateDir, "task-workspaces", "repo-a", "workitem_42", "wt")
	if err := os.MkdirAll(worktreeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1_700_000_100, 0)
	baseStartNS := now.Add(-10 * time.Second).UnixNano()

	rawProcs := []rawOSProcess{
		// Unrelated user apps that MUST NEVER appear in snapshots.
		{PID: 100, PPID: 1, PGID: 100, StartTimeNS: baseStartNS, Name: "Finder", ExecPath: "/System/Library/CoreServices/Finder.app/Contents/MacOS/Finder", MemoryBytes: 300 << 20},
		{PID: 101, PPID: 1, PGID: 101, StartTimeNS: baseStartNS, Name: "WindowServer", ExecPath: "/System/Library/PrivateFrameworks/SkyLight.framework/WindowServer", MemoryBytes: 900 << 20},
		{PID: 102, PPID: 1, PGID: 102, StartTimeNS: baseStartNS, Name: "Safari", ExecPath: "/Applications/Safari.app/Contents/MacOS/Safari", MemoryBytes: 1200 << 20},
		// Daemon ancestor (Electron main) + Daemon self.
		{PID: 400, PPID: 1, PGID: 400, StartTimeNS: baseStartNS, Name: "Electron", ExecPath: "/Applications/LingerX.app/Contents/MacOS/LingerX", MemoryBytes: 250 << 20},
		{PID: 500, PPID: 400, PGID: 500, StartTimeNS: baseStartNS, Name: "linger-computer-daemon", ExecPath: "/usr/local/bin/linger-computer-daemon", MemoryBytes: 120 << 20},
		// Tier 1 active op process + Tier 2 env-scrubbed child (build tool) + secret redaction check.
		{
			PID: 601, PPID: 500, PGID: 601, StartTimeNS: baseStartNS, Name: "codex",
			Args:        []string{"codex", "--token=sk-supersecret12345678", "run"},
			MemoryBytes: 300 << 20,
			Env: map[string]string{
				localproc.EnvManaged:        "1",
				localproc.EnvDaemonInstance: "daemon-500-live",
				localproc.EnvDaemonPID:      "500",
				localproc.EnvOperationID:    "op-active",
				localproc.EnvAgentID:        "agent-coder",
			},
		},
		{
			PID: 602, PPID: 601, PGID: 601, StartTimeNS: baseStartNS, Name: "vitest",
			Args:        []string{"node", "vitest", "run"},
			MemoryBytes: 500 << 20,
		},
		// Tier 1 settling op (finished 2s ago, within 5s grace => NOT orphan).
		{
			PID: 610, PPID: 500, PGID: 610, StartTimeNS: baseStartNS, Name: "node",
			MemoryBytes: 150 << 20,
			Env: map[string]string{
				localproc.EnvManaged:        "1",
				localproc.EnvDaemonInstance: "daemon-500-live",
				localproc.EnvDaemonPID:      "500",
				localproc.EnvOperationID:    "op-settling",
			},
		},
		// Tier 1 stale op (finished 20s ago, past 5s grace => ORPHAN).
		{
			PID: 620, PPID: 1, PGID: 620, StartTimeNS: baseStartNS, Name: "node",
			MemoryBytes: 250 << 20,
			Env: map[string]string{
				localproc.EnvManaged:        "1",
				localproc.EnvDaemonInstance: "daemon-500-live",
				localproc.EnvDaemonPID:      "500",
				localproc.EnvOperationID:    "op-stale",
			},
		},
		// Tier 1 dead daemon orphan.
		{
			PID: 630, PPID: 1, PGID: 630, StartTimeNS: baseStartNS, Name: "playwright",
			MemoryBytes: 400 << 20,
			Env: map[string]string{
				localproc.EnvManaged:        "1",
				localproc.EnvDaemonInstance: "daemon-999-dead",
				localproc.EnvDaemonPID:      "999",
				localproc.EnvOperationID:    "op-old",
			},
		},
		// Tier 3 reparented untagged process anchored in workitem_42/wt => ORPHAN.
		{
			PID: 640, PPID: 1, PGID: 640, StartTimeNS: baseStartNS, Name: "esbuild",
			CWD:         worktreeDir,
			MemoryBytes: 180 << 20,
		},
		// Parked resident process.
		{
			PID: 650, PPID: 500, PGID: 650, StartTimeNS: baseStartNS, Name: "claude",
			MemoryBytes: 220 << 20,
			Env: map[string]string{
				localproc.EnvManaged:        "1",
				localproc.EnvDaemonInstance: "daemon-500-live",
				localproc.EnvDaemonPID:      "500",
				localproc.EnvOperationID:    "op-parked",
			},
		},
	}

	svc := NewService(Dependencies{
		StateDirectory:   stateDir,
		DaemonPID:        500,
		DaemonInstanceID: "daemon-500-live",
		SampleHostMemory: fixedHostMemory("normal", 24, 12, 1),
		SampleHostExtras: func() hostExtras { return hostExtras{CPUCores: 8} },
		ActiveOperations: func() []ActiveOperation {
			return []ActiveOperation{{OperationID: "op-active", AgentID: "agent-coder", RuntimeType: "codex"}}
		},
		IsRecentlyFinishedOp: func(opID string, _ time.Time, _ time.Duration) bool {
			return opID == "op-settling"
		},
		ParkedResidentOpIDs: func() map[string]bool {
			return map[string]bool{"op-parked": true}
		},
		ScanHostProcesses: func() ([]rawOSProcess, error) { return rawProcs, nil },
		Now:               func() time.Time { return now },
	})

	snap, err := svc.Snapshot()
	if err != nil {
		t.Fatalf("Snapshot() error = %v", err)
	}

	flat := flattenNodes(snap.Processes)
	for _, forbidden := range []int{100, 101, 102, 400} {
		if _, found := flat[forbidden]; found {
			t.Fatalf("non-LingerX or ancestor PID %d leaked into snapshot", forbidden)
		}
	}
	if node := flat[500]; node == nil || node.CanKill || node.Category != CategoryCoreEngine {
		t.Fatalf("daemon core node = %+v, want non-killable core_engine", node)
	}
	if node := flat[601]; node == nil || node.SubtreeMemoryBytes != 800<<20 || strings.Contains(node.CommandSummary, "sk-supersecret") {
		t.Fatalf("active op root node = %+v, want 800MiB subtree and redacted secret", node)
	}
	if node := flat[602]; node == nil || node.AttributionTier != 2 || node.OperationID != "op-active" || node.Role != RoleBuild {
		t.Fatalf("tier 2 child node = %+v", node)
	}
	// Tier 1 settling op (finished 2s ago, within 5s grace => NOT orphan).
	if node := flat[610]; node == nil || node.IsOrphan {
		t.Fatalf("settling op within 5s grace should NOT be marked orphan: %+v", node)
	}
	for _, orphanPID := range []int{620, 630} {
		if node := flat[orphanPID]; node == nil || !node.IsOrphan || !node.CanKill {
			t.Fatalf("expected PID %d to be killable orphan, got %+v", orphanPID, node)
		}
	}
	// Tier 3 untagged path-only process MUST be display-only path_hint (can_kill=false, is_orphan=false).
	if node := flat[640]; node == nil || node.AttributionTier != 3 || node.WorkitemID != "workitem_42" || node.OwnershipSource != string(localproc.OwnershipPathHint) || node.CanKill || node.IsOrphan || node.KillScope != KillScopeNone {
		t.Fatalf("tier 3 path-only node = %+v, want non-killable path_hint display node", node)
	}
	if node := flat[650]; node == nil || node.Category != CategoryParkedResidents || node.IsOrphan {
		t.Fatalf("parked resident node = %+v", node)
	}
	if snap.Summary.OrphanCount != 2 {
		t.Fatalf("orphan count = %d, want 2 (path_hint PID 640 excluded)", snap.Summary.OrphanCount)
	}
	if len(snap.Tasks) != 1 || snap.Tasks[0].SubtreeMemoryBytes != 800<<20 {
		t.Fatalf("tasks = %+v, want 1 active task with 800MiB subtree", snap.Tasks)
	}
}

func TestForeignLiveDaemonProtected(t *testing.T) {
	now := time.Unix(1_700_000_200, 0)
	startNS := now.Add(-30 * time.Second).UnixNano()
	rawProcs := []rawOSProcess{
		{PID: 500, PPID: 1, PGID: 500, StartTimeNS: startNS, Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
		{PID: 700, PPID: 1, PGID: 700, StartTimeNS: startNS, Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
		{
			PID: 701, PPID: 700, PGID: 701, StartTimeNS: startNS, Name: "codex",
			Env: map[string]string{
				localproc.EnvManaged:        "1",
				localproc.EnvDaemonInstance: "daemon-700-old",
				localproc.EnvDaemonPID:      "700",
				localproc.EnvOperationID:    "op-live-old",
			},
		},
	}

	svc := NewService(Dependencies{
		StateDirectory:    t.TempDir(),
		DaemonPID:         500,
		DaemonInstanceID:  "daemon-500-new",
		SampleHostMemory:  fixedHostMemory("normal", 24, 12, 0),
		ScanHostProcesses: func() ([]rawOSProcess, error) { return rawProcs, nil },
		Now:               func() time.Time { return now },
	})

	snap, err := svc.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	flat := flattenNodes(snap.Processes)
	if node := flat[701]; node == nil || node.IsOrphan || node.CanKill {
		t.Fatalf("foreign live daemon child must be protected, got %+v", node)
	}
	_, err = svc.ExecuteAction(context.Background(), ActionRequest{
		Action:      ActionKillTree,
		PID:         701,
		StartTimeNS: startNS,
	})
	if err == nil || !strings.Contains(err.Error(), ErrForbiddenTarget.Error()) {
		t.Fatalf("expected ErrForbiddenTarget for foreign live daemon child, got %v", err)
	}
}

func TestActionSecurityWhitelistAndBirthTimeLock(t *testing.T) {
	now := time.Unix(1_700_000_300, 0)
	startNS := now.Add(-15 * time.Second).UnixNano()
	var signaledMu sync.Mutex
	signaled := map[int]bool{}

	rawProcs := []rawOSProcess{
		{PID: 100, PPID: 1, PGID: 100, StartTimeNS: startNS, Name: "Finder"},
		{PID: 500, PPID: 1, PGID: 500, StartTimeNS: startNS, Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
		{
			PID: 801, PPID: 1, PGID: 801, StartTimeNS: startNS, Name: "node", MemoryBytes: 128 << 20,
			Env: map[string]string{
				localproc.EnvManaged:        "1",
				localproc.EnvDaemonInstance: "daemon-dead",
				localproc.EnvDaemonPID:      "99999",
				localproc.EnvOperationID:    "op-orphan",
			},
		},
		{PID: 802, PPID: 801, PGID: 801, StartTimeNS: startNS, Name: "esbuild", MemoryBytes: 64 << 20},
	}

	svc := NewService(Dependencies{
		StateDirectory:    t.TempDir(),
		DaemonPID:         500,
		DaemonInstanceID:  "daemon-500",
		SampleHostMemory:  fixedHostMemory("normal", 24, 12, 0),
		ScanHostProcesses: func() ([]rawOSProcess, error) { return rawProcs, nil },
		VerifyProcessIdentity: func(pid int, gotStartNS int64) bool {
			signaledMu.Lock()
			gone := signaled[pid]
			signaledMu.Unlock()
			return !gone && (pid == 801 || pid == 802) && gotStartNS == startNS
		},
		SignalProcess: func(pid int, _ bool) error {
			signaledMu.Lock()
			signaled[pid] = true
			signaledMu.Unlock()
			return nil
		},
		Now: func() time.Time { return now },
	})

	handler := svc.HTTPHandler()

	// 1. Attempting to kill Finder (unrelated process) MUST return 403.
	reqBody, _ := json.Marshal(ActionRequest{Action: ActionKillTree, PID: 100, StartTimeNS: startNS})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/resources/actions", bytes.NewReader(reqBody)))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("killing unrelated PID returned %d, want 403: %s", rec.Code, rec.Body.String())
	}

	// 2. Attempting to kill daemon self PID MUST return 403.
	reqBody, _ = json.Marshal(ActionRequest{Action: ActionTerminateTree, PID: 500, StartTimeNS: startNS})
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/resources/actions", bytes.NewReader(reqBody)))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("killing daemon self PID returned %d, want 403", rec.Code)
	}

	// 3. Stale start_time_ns MUST return 409 conflict without signaling anything.
	reqBody, _ = json.Marshal(ActionRequest{Action: ActionTerminateTree, PID: 801, StartTimeNS: startNS + 1})
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/resources/actions", bytes.NewReader(reqBody)))
	if rec.Code != http.StatusConflict {
		t.Fatalf("stale start_time_ns returned %d, want 409", rec.Code)
	}
	if len(signaled) != 0 {
		t.Fatalf("expected 0 signals on failed checks, got %+v", signaled)
	}

	// 4. Valid killable orphan + exact birth-time lock signals parent + descendant.
	reqBody, _ = json.Marshal(ActionRequest{Action: ActionTerminateTree, PID: 801, StartTimeNS: startNS})
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/resources/actions", bytes.NewReader(reqBody)))
	if rec.Code != http.StatusOK {
		t.Fatalf("valid terminate_tree returned %d: %s", rec.Code, rec.Body.String())
	}
	if !signaled[801] || !signaled[802] {
		t.Fatalf("expected subtree 801 and 802 signaled, got %+v", signaled)
	}
}

func TestPolicyPersistenceAndLiveHooks(t *testing.T) {
	dir := t.TempDir()
	var (
		guardMode      string
		residentTTL    time.Duration
		residentCap    int
		pressureCalled bool
	)
	makeSvc := func() *Service {
		return NewService(Dependencies{
			StateDirectory:        dir,
			DaemonPID:             500,
			DaemonInstanceID:      "daemon-500",
			SampleHostMemory:      fixedHostMemory("normal", 24, 12, 0),
			ApplyChildGuardPolicy: func(m string) { guardMode = m },
			ApplyResidentTTL:      func(ttl time.Duration) { residentTTL = ttl },
			ApplyResidentCap:      func(limit int) { residentCap = limit },
			ApplyPressurePolicy: func(stagger bool, warnB, critB int64, warnPct, critPct float64) {
				pressureCalled = stagger && warnB > 0 && critB > warnB && warnPct > critPct
			},
		})
	}

	svc := makeSvc()
	handler := svc.HTTPHandler()

	// Invalid policy returns 400.
	badBody, _ := json.Marshal(ResourcePolicy{ChildResourceGuard: "turbo", SwapWarningGB: 10, SwapCriticalGB: 5})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/resources/policy", bytes.NewReader(badBody)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid policy status = %d, want 400", rec.Code)
	}

	// Valid update persists and applies live hooks.
	nextPolicy := ResourcePolicy{
		ChildResourceGuard:     "conservative",
		PressureStaggerEnabled: true,
		SwapWarningGB:          3.5,
		SwapCriticalGB:         7.0,
		RAMWarningAvailPct:     20,
		RAMCriticalAvailPct:    10,
		ResidentIdleTTLMinutes: 8,
		SharedResidentIdleCap:  4,
	}
	goodBody, _ := json.Marshal(nextPolicy)
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPut, "/v1/resources/policy", bytes.NewReader(goodBody)))
	if rec.Code != http.StatusOK {
		t.Fatalf("valid policy status = %d: %s", rec.Code, rec.Body.String())
	}
	if guardMode != "conservative" || residentTTL != 8*time.Minute || residentCap != 4 || !pressureCalled {
		t.Fatalf("live hooks mismatch: guard=%q ttl=%v cap=%d pressure=%v", guardMode, residentTTL, residentCap, pressureCalled)
	}

	// Reload from disk in fresh Service instance.
	reloaded := makeSvc()
	got := reloaded.GetPolicy()
	if got.ChildResourceGuard != "conservative" || got.ResidentIdleTTLMinutes != 8 || got.SharedResidentIdleCap != 4 {
		t.Fatalf("reloaded policy mismatch: %+v", got)
	}
}

func TestOneClickReliefRespectsActiveOperations(t *testing.T) {
	var unloadCalls atomic.Int32
	var evictCalls atomic.Int32
	active := true

	svc := NewService(Dependencies{
		StateDirectory:   t.TempDir(),
		DaemonPID:        500,
		DaemonInstanceID: "daemon-500",
		SampleHostMemory: fixedHostMemory("warning", 24, 3, 5),
		ActiveOperations: func() []ActiveOperation {
			if active {
				return []ActiveOperation{{OperationID: "op-live"}}
			}
			return nil
		},
		EvictIdleResidents: func(string) (int, error) {
			evictCalls.Add(1)
			return 2, nil
		},
		UnloadIdleModels: func(context.Context, string) (int, int64, error) {
			unloadCalls.Add(1)
			return 1, 4 << 30, nil
		},
		ScanHostProcesses: func() ([]rawOSProcess, error) { return nil, nil },
		ReapStaleOrphans:  func(string, int, string) localproc.ReapReport { return localproc.ReapReport{} },
	})

	// While an operation is active, one-click relief evicts idle residents but must NOT unload models.
	res, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionOneClickRelief})
	if err != nil {
		t.Fatal(err)
	}
	if res.ResidentsEvicted != 2 || res.ModelsUnloaded != 0 || unloadCalls.Load() != 0 {
		t.Fatalf("active-op relief = %+v unloadCalls=%d", res, unloadCalls.Load())
	}

	// Once idle, one-click relief also unloads idle models.
	active = false
	res, err = svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionOneClickRelief})
	if err != nil {
		t.Fatal(err)
	}
	if res.ModelsUnloaded != 1 || unloadCalls.Load() != 1 || evictCalls.Load() != 2 {
		t.Fatalf("idle relief = %+v unloadCalls=%d evictCalls=%d", res, unloadCalls.Load(), evictCalls.Load())
	}
}

func flattenNodes(roots []ProcessNode) map[int]*ProcessNode {
	out := make(map[int]*ProcessNode)
	var walk func(list []ProcessNode)
	walk = func(list []ProcessNode) {
		for i := range list {
			node := list[i]
			copied := node
			out[node.PID] = &copied
			if len(node.Children) > 0 {
				walk(node.Children)
			}
		}
	}
	walk(roots)
	return out
}

func TestReusedResidentProtectedAcrossSnapshotReapReliefAndStaleStop(t *testing.T) {
	now := time.Unix(1_700_001_000, 0)
	startNS := now.Add(-60 * time.Second).UnixNano()

	var signaledMu sync.Mutex
	signaled := map[int]bool{}
	var cancelCalls []string

	// Resident PID 651 was spawned by op-A (finished >5s ago), parked, and then
	// taken/reused by active op-B. Its OS env still holds LINGERX_OP_ID=op-A.
	rawProcs := []rawOSProcess{
		{PID: 500, PPID: 1, PGID: 500, StartTimeNS: startNS, Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
		{
			PID: 651, PPID: 500, PGID: 651, StartTimeNS: startNS, Name: "codex",
			MemoryBytes: 350 << 20,
			Env: map[string]string{
				localproc.EnvManaged:        "1",
				localproc.EnvDaemonInstance: "daemon-500",
				localproc.EnvDaemonPID:      "500",
				localproc.EnvOperationID:    "op-A",
				localproc.EnvAgentID:        "agent-1",
			},
		},
		{PID: 652, PPID: 651, PGID: 651, StartTimeNS: startNS, Name: "node", MemoryBytes: 120 << 20},
	}

	svc := NewService(Dependencies{
		StateDirectory:   t.TempDir(),
		DaemonPID:        500,
		DaemonInstanceID: "daemon-500",
		SampleHostMemory: fixedHostMemory("warning", 24, 3, 5),
		ActiveOperations: func() []ActiveOperation {
			return []ActiveOperation{{OperationID: "op-B", AgentID: "agent-1", RuntimeType: "codex"}}
		},
		IsRecentlyFinishedOp: func(string, time.Time, time.Duration) bool { return false },
		LiveResidents: func() []LiveResident {
			return []LiveResident{{
				PID:          651,
				Provider:     "codex",
				AgentID:      "agent-1",
				LineageOpID:  "op-A",
				ConsumerOpID: "op-B",
				Parked:       false,
			}}
		},
		CancelOperation: func(opID, _ string) (bool, localproc.ReapReport, error) {
			cancelCalls = append(cancelCalls, opID)
			if opID != "op-B" {
				return false, localproc.ReapReport{}, nil
			}
			return true, localproc.ReapReport{}, nil
		},
		ScanHostProcesses: func() ([]rawOSProcess, error) { return rawProcs, nil },
		ReapStaleOrphans:  func(string, int, string) localproc.ReapReport { return localproc.ReapReport{} },
		VerifyProcessIdentity: func(pid int, gotStartNS int64) bool {
			return (pid == 651 || pid == 652) && gotStartNS == startNS
		},
		SignalProcess: func(pid int, _ bool) error {
			signaledMu.Lock()
			signaled[pid] = true
			signaledMu.Unlock()
			return nil
		},
		Now: func() time.Time { return now },
	})

	snap, err := svc.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	flat := flattenNodes(snap.Processes)
	for _, pid := range []int{651, 652} {
		node := flat[pid]
		if node == nil || node.IsOrphan || node.CanKill || node.Category != CategoryActiveTasks || node.OperationID != "op-B" || node.KillScope != KillScopeOperation {
			t.Fatalf("reused resident PID %d misclassified: %+v", pid, node)
		}
	}
	if snap.Summary.OrphanCount != 0 {
		t.Fatalf("expected 0 orphans for reused resident, got %d", snap.Summary.OrphanCount)
	}

	// reap_orphans and one_click_relief must NOT touch PID 651 or 652.
	if _, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionReapOrphans}); err != nil {
		t.Fatalf("reap_orphans err: %v", err)
	}
	if _, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionOneClickRelief}); err != nil {
		t.Fatalf("one_click_relief err: %v", err)
	}
	// Direct terminate_tree / kill_tree must be rejected with ErrForbiddenTarget.
	for _, act := range []string{ActionTerminateTree, ActionKillTree} {
		if _, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: act, PID: 651, StartTimeNS: startNS}); err == nil || !strings.Contains(err.Error(), ErrForbiddenTarget.Error()) {
			t.Fatalf("%s on active reused resident err = %v, want ErrForbiddenTarget", act, err)
		}
	}
	// Expired stop_operation(op-A) must return 404 (ErrOperationNotFound) without killing anything.
	handler := svc.HTTPHandler()
	reqBody, _ := json.Marshal(ActionRequest{Action: ActionStopOperation, OperationID: "op-A"})
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/resources/actions", bytes.NewReader(reqBody)))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expired stop_operation(op-A) status = %d, want 404: %s", rec.Code, rec.Body.String())
	}

	signaledMu.Lock()
	if len(signaled) != 0 {
		t.Fatalf("expected 0 signals to active reused resident, got %+v", signaled)
	}
	signaledMu.Unlock()
}

func TestPathCorrelationAndPGIDHintNeverKillableOrReaped(t *testing.T) {
	stateDir := t.TempDir()
	wtDir := filepath.Join(stateDir, "task-workspaces", "repo-x", "workitem_77", "wt")
	if err := os.MkdirAll(wtDir, 0o755); err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1_700_002_000, 0)
	startNS := now.Add(-30 * time.Second).UnixNano()

	signaled := map[int]bool{}
	rawProcs := []rawOSProcess{
		{PID: 500, PPID: 1, PGID: 500, StartTimeNS: startNS, Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
		// User editor opened inside task-workspaces/workitem_77/wt, PPID=1, no LINGERX_MANAGED=1.
		{PID: 710, PPID: 1, PGID: 710, StartTimeNS: startNS, Name: "code-helper", CWD: wtDir, Args: []string{"code", wtDir}, MemoryBytes: 400 << 20},
		// Verified managed orphan sharing PGID 720 with an unrelated user process PID 721 (PPID=1).
		{
			PID: 720, PPID: 1, PGID: 720, StartTimeNS: startNS, Name: "node", MemoryBytes: 100 << 20,
			Env: map[string]string{
				localproc.EnvManaged:        "1",
				localproc.EnvDaemonInstance: "daemon-500",
				localproc.EnvDaemonPID:      "500",
				localproc.EnvOperationID:    "op-dead",
			},
		},
		{PID: 721, PPID: 1, PGID: 720, StartTimeNS: startNS, Name: "zsh", MemoryBytes: 50 << 20},
	}

	svc := NewService(Dependencies{
		StateDirectory:    stateDir,
		DaemonPID:         500,
		DaemonInstanceID:  "daemon-500",
		SampleHostMemory:  fixedHostMemory("normal", 24, 12, 0),
		ScanHostProcesses: func() ([]rawOSProcess, error) { return rawProcs, nil },
		ReapStaleOrphans:  func(string, int, string) localproc.ReapReport { return localproc.ReapReport{} },
		VerifyProcessIdentity: func(pid int, gotStartNS int64) bool {
			return !signaled[pid] && gotStartNS == startNS
		},
		SignalProcess: func(pid int, _ bool) error {
			signaled[pid] = true
			return nil
		},
		Now: func() time.Time { return now },
	})

	snap, err := svc.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	flat := flattenNodes(snap.Processes)
	if n := flat[710]; n == nil || n.OwnershipSource != string(localproc.OwnershipPathHint) || n.CanKill || n.IsOrphan {
		t.Fatalf("user editor in worktree = %+v, want non-killable path_hint", n)
	}
	if n := flat[721]; n == nil || n.OwnershipSource != string(localproc.OwnershipPGIDHint) || n.CanKill || n.IsOrphan {
		t.Fatalf("same-PGID bystander = %+v, want non-killable pgid_hint", n)
	}

	// terminate_tree and kill_tree must reject both PID 710 and PID 721.
	for _, pid := range []int{710, 721} {
		for _, act := range []string{ActionTerminateTree, ActionKillTree} {
			if _, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: act, PID: pid, StartTimeNS: startNS}); err == nil || !strings.Contains(err.Error(), ErrForbiddenTarget.Error()) {
				t.Fatalf("%s on hint PID %d err = %v, want ErrForbiddenTarget", act, pid, err)
			}
		}
	}

	// reap_orphans must ONLY reap verified orphan 720, never 710 or 721.
	res, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionReapOrphans})
	if err != nil {
		t.Fatal(err)
	}
	if !res.OK || res.OrphansReaped != 1 || !signaled[720] || signaled[710] || signaled[721] {
		t.Fatalf("reap_orphans res=%+v signaled=%+v", res, signaled)
	}
}

func TestCommandSummaryTokenAwareRedaction(t *testing.T) {
	svc := NewService(Dependencies{StateDirectory: t.TempDir(), DaemonPID: 500})
	svc.homeDir = "/Users/alice"

	summary := svc.sanitizeCommandSummary(rawOSProcess{
		Name:     "curl",
		ExecPath: "/usr/bin/curl",
		Args: []string{
			"/usr/bin/curl",
			"--token", "secret_abc_999",
			"-H", "Authorization: Bearer tok_xyz_777",
			"--api-key=sk-live1234567890",
			"https://alice:hunter2@api.internal/v1?token=qtok_888",
			"/opt/private/creds/master.key",
		},
	})

	for _, leaked := range []string{
		"secret_abc_999",
		"tok_xyz_777",
		"sk-live1234567890",
		"hunter2",
		"qtok_888",
		"/opt/private/creds",
	} {
		if strings.Contains(summary, leaked) {
			t.Fatalf("command summary leaked %q: %q", leaked, summary)
		}
	}
	if !strings.Contains(summary, "[REDACTED]") {
		t.Fatalf("expected [REDACTED] markers in summary: %q", summary)
	}

	pathSummary := svc.sanitizeCommandSummary(rawOSProcess{
		Name:     "node",
		ExecPath: "/usr/local/bin/node",
		Args:     []string{"/usr/local/bin/node", "/opt/private/creds/master.key", "/Users/bob/secret-repo/app.js"},
	})
	for _, leaked := range []string{"/opt/private/creds", "/Users/bob"} {
		if strings.Contains(pathSummary, leaked) {
			t.Fatalf("path summary leaked %q: %q", leaked, pathSummary)
		}
	}
}

func TestForeignDaemonProtectedWhenMissingFromSingleScan(t *testing.T) {
	now := time.Unix(1_700_003_000, 0)
	startNS := now.Add(-20 * time.Second).UnixNano()

	// Foreign daemon PID 700 is missing from rawProcs (simulating incomplete scan / EPERM)
	// but direct PID liveness probe reports alive (true).
	rawProcs := []rawOSProcess{
		{PID: 500, PPID: 1, PGID: 500, StartTimeNS: startNS, Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
		{
			PID: 701, PPID: 700, PGID: 701, StartTimeNS: startNS, Name: "codex",
			Env: map[string]string{
				localproc.EnvManaged:        "1",
				localproc.EnvDaemonInstance: "daemon-700-old",
				localproc.EnvDaemonPID:      "700",
				localproc.EnvOperationID:    "op-hot-update",
			},
		},
	}

	signaled := false
	svc := NewService(Dependencies{
		StateDirectory:    t.TempDir(),
		DaemonPID:         500,
		DaemonInstanceID:  "daemon-500-new",
		SampleHostMemory:  fixedHostMemory("normal", 24, 12, 0),
		ScanHostProcesses: func() ([]rawOSProcess, error) { return rawProcs, nil },
		IsPIDAlive:        func(pid int) bool { return pid == 700 },
		ReapStaleOrphans:  func(string, int, string) localproc.ReapReport { return localproc.ReapReport{} },
		VerifyProcessIdentity: func(pid int, gotStartNS int64) bool {
			return pid == 701 && gotStartNS == startNS
		},
		SignalProcess: func(int, bool) error {
			signaled = true
			return nil
		},
		Now: func() time.Time { return now },
	})

	snap, err := svc.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	flat := flattenNodes(snap.Processes)
	if n := flat[701]; n == nil || n.IsOrphan || n.CanKill {
		t.Fatalf("missing-from-enum live foreign daemon child must be protected, got %+v", n)
	}
	if _, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionReapOrphans}); err != nil {
		t.Fatal(err)
	}
	if signaled {
		t.Fatal("reap_orphans signaled child of live foreign daemon")
	}
}

func TestStartTimeNSSerializesAsExactDecimalStringBeyondMaxSafeInt(t *testing.T) {
	const realStartNS int64 = 1797331200123456789 // > JS Number.MAX_SAFE_INTEGER
	now := time.Unix(0, realStartNS).Add(10 * time.Second)
	signaled := map[int]bool{}

	rawProcs := []rawOSProcess{
		{PID: 500, PPID: 1, PGID: 500, StartTimeNS: realStartNS, Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
		{
			PID: 901, PPID: 1, PGID: 901, StartTimeNS: realStartNS, Name: "node", MemoryBytes: 100 << 20,
			Env: map[string]string{
				localproc.EnvManaged:        "1",
				localproc.EnvDaemonInstance: "daemon-500",
				localproc.EnvDaemonPID:      "500",
				localproc.EnvOperationID:    "op-old",
			},
		},
	}

	svc := NewService(Dependencies{
		StateDirectory:    t.TempDir(),
		DaemonPID:         500,
		DaemonInstanceID:  "daemon-500",
		SampleHostMemory:  fixedHostMemory("normal", 24, 12, 0),
		ScanHostProcesses: func() ([]rawOSProcess, error) { return rawProcs, nil },
		VerifyProcessIdentity: func(pid int, gotStartNS int64) bool {
			return !signaled[pid] && pid == 901 && gotStartNS == realStartNS
		},
		SignalProcess: func(pid int, _ bool) error {
			signaled[pid] = true
			return nil
		},
		Now: func() time.Time { return now },
	})

	handler := svc.HTTPHandler()
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/resources/snapshot", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("snapshot status = %d", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), `"start_time_ns":"1797331200123456789"`) {
		t.Fatalf("expected exact decimal string start_time_ns in JSON, got %s", rec.Body.String())
	}

	// Non-numeric string must be rejected with 400.
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/resources/actions", strings.NewReader(`{"action":"terminate_tree","pid":901,"start_time_ns":"not-a-number"}`)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("non-numeric start_time_ns status = %d, want 400", rec.Code)
	}

	// Valid exact decimal string succeeds cleanly.
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/resources/actions", strings.NewReader(`{"action":"terminate_tree","pid":901,"start_time_ns":"1797331200123456789"}`)))
	if rec.Code != http.StatusOK || !signaled[901] {
		t.Fatalf("valid decimal string terminate_tree status=%d body=%s signaled=%v", rec.Code, rec.Body.String(), signaled)
	}
}

func TestFailedAndPartialActionsReportTruthfulCountsAndPreserveOrphanCache(t *testing.T) {
	now := time.Unix(1_700_004_000, 0)
	startNS := now.Add(-20 * time.Second).UnixNano()
	exited := map[int]bool{}

	rawProcs := []rawOSProcess{
		{PID: 500, PPID: 1, PGID: 500, StartTimeNS: startNS, Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
		{
			PID: 810, PPID: 1, PGID: 810, StartTimeNS: startNS, Name: "node", MemoryBytes: 120 << 20,
			Env: map[string]string{localproc.EnvManaged: "1", localproc.EnvDaemonInstance: "daemon-500", localproc.EnvDaemonPID: "500", localproc.EnvOperationID: "op-gone-1"},
		},
		{
			PID: 811, PPID: 1, PGID: 811, StartTimeNS: startNS, Name: "node", MemoryBytes: 240 << 20,
			Env: map[string]string{localproc.EnvManaged: "1", localproc.EnvDaemonInstance: "daemon-500", localproc.EnvDaemonPID: "500", localproc.EnvOperationID: "op-gone-2"},
		},
	}

	svc := NewService(Dependencies{
		StateDirectory:    t.TempDir(),
		DaemonPID:         500,
		DaemonInstanceID:  "daemon-500",
		SampleHostMemory:  fixedHostMemory("normal", 24, 12, 0),
		ScanHostProcesses: func() ([]rawOSProcess, error) { return rawProcs, nil },
		ReapStaleOrphans:  func(string, int, string) localproc.ReapReport { return localproc.ReapReport{} },
		VerifyProcessIdentity: func(pid int, gotStartNS int64) bool {
			return !exited[pid] && (pid == 810 || pid == 811) && gotStartNS == startNS
		},
		SignalProcess: func(pid int, _ bool) error {
			if pid == 810 {
				exited[pid] = true
				return nil
			}
			return os.ErrPermission
		},
		Now: func() time.Time { return now },
	})

	res, err := svc.ExecuteAction(context.Background(), ActionRequest{Action: ActionReapOrphans})
	if err != nil {
		t.Fatal(err)
	}
	if res.OK || !res.Partial || res.RequestedCount != 2 || res.ConfirmedCount != 1 || res.FailedCount != 1 || res.OrphansReaped != 1 || res.ReclaimedBytesEstimate != 120<<20 {
		t.Fatalf("partial reap_orphans result = %+v", res)
	}
	health := svc.Health()
	if health.KnownOrphanCount != 1 || health.KnownOrphanBytes != 240<<20 {
		t.Fatalf("survivor orphan must stay in health cache truthfully, got %+v", health)
	}
}

func TestPolicyValidationRoundsBeforeWarnCritComparison(t *testing.T) {
	bad := DefaultPolicy()
	bad.SwapWarningGB = 4.01
	bad.SwapCriticalGB = 4.04
	if _, err := ValidatePolicy(bad); err == nil {
		t.Fatal("expected 4.01 vs 4.04 (both rounding to 4.0) to fail ValidatePolicy")
	}

	good := DefaultPolicy()
	good.SwapWarningGB = 4.0
	good.SwapCriticalGB = 4.5
	validated, err := ValidatePolicy(good)
	if err != nil || validated.SwapWarningGB != 4.0 || validated.SwapCriticalGB != 4.5 {
		t.Fatalf("expected valid policy, got %+v err=%v", validated, err)
	}
}

func TestHealthTracksAndPrunesOrphansWithoutFullHostScan(t *testing.T) {
	var scanCalls atomic.Int32
	alive := true
	const startNS int64 = 1797331200000000001

	svc := NewService(Dependencies{
		StateDirectory:   t.TempDir(),
		DaemonPID:        500,
		DaemonInstanceID: "daemon-500",
		SampleHostMemory: fixedHostMemory("normal", 24, 12, 0),
		ScanHostProcesses: func() ([]rawOSProcess, error) {
			scanCalls.Add(1)
			return nil, nil
		},
		VerifyProcessIdentity: func(pid int, gotStartNS int64) bool {
			return alive && pid == 950 && gotStartNS == startNS
		},
	})

	svc.RecordObservedOrphan(950, startNS, 180<<20)
	h1 := svc.Health()
	if h1.KnownOrphanCount != 1 || h1.KnownOrphanBytes != 180<<20 || scanCalls.Load() != 0 {
		t.Fatalf("expected observed orphan visible in zero-scan health, got %+v scans=%d", h1, scanCalls.Load())
	}

	alive = false
	h2 := svc.Health()
	if h2.KnownOrphanCount != 0 || h2.KnownOrphanBytes != 0 || scanCalls.Load() != 0 {
		t.Fatalf("expected exited orphan pruned in zero-scan health, got %+v scans=%d", h2, scanCalls.Load())
	}
}

func TestSnapshotExtraPIDMetricsAndMissingPolicyPreservesEnvDefault(t *testing.T) {
	now := time.Unix(1_700_005_000, 0)
	startNS := now.Add(-10 * time.Second).UnixNano()
	var childGuardCalls []string

	rawProcs := []rawOSProcess{
		{PID: 500, PPID: 1, PGID: 500, StartTimeNS: startNS, Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
		{PID: 910, PPID: 1, PGID: 910, StartTimeNS: startNS, Name: "teamhub", MemoryBytes: 256 << 20, CPUTimeNS: 500_000_000},
	}

	svc := NewService(Dependencies{
		StateDirectory:           t.TempDir(),
		DaemonPID:                500,
		DaemonInstanceID:         "daemon-500",
		SampleHostMemory:         fixedHostMemory("normal", 24, 12, 0),
		ScanHostProcesses:        func() ([]rawOSProcess, error) { return rawProcs, nil },
		ResolveDefaultChildGuard: func() string { return "off" },
		ApplyChildGuardPolicy:    func(mode string) { childGuardCalls = append(childGuardCalls, mode) },
		Now:                      func() time.Time { return now },
	})

	// Missing policy file must NOT call ApplyChildGuardPolicy("balanced") and must surface env mode "off".
	if len(childGuardCalls) != 0 {
		t.Fatalf("missing policy file must not clobber env default, got ApplyChildGuardPolicy calls: %v", childGuardCalls)
	}
	pol := svc.GetPolicy()
	if pol.ChildResourceGuard != "off" || pol.PolicySource != "env" {
		t.Fatalf("expected env-backed child_resource_guard=off, got %+v", pol)
	}

	// Extra PID metrics return real memory for core service PID 910 without leaking it into processes tree.
	handler := svc.HTTPHandler()
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/resources/snapshot?extra_pids=910", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("snapshot extra_pids status = %d: %s", rec.Code, rec.Body.String())
	}
	var snap ResourceSnapshot
	if err := json.Unmarshal(rec.Body.Bytes(), &snap); err != nil {
		t.Fatalf("unmarshal snapshot: %v", err)
	}
	metric, ok := snap.ExtraPIDMetrics["910"]
	if !ok || metric.MemoryBytes != 256<<20 {
		t.Fatalf("expected extra_pid_metrics[910]=256MiB, got %+v", snap.ExtraPIDMetrics)
	}
	if _, leaked := flattenNodes(snap.Processes)[910]; leaked {
		t.Fatal("extra_pids must not leak unrelated PID into attributed processes tree")
	}

	// Explicit SetPolicy persists file and now overrides env default.
	saved, err := svc.SetPolicy(DefaultPolicy())
	if err != nil {
		t.Fatal(err)
	}
	if saved.ChildResourceGuard != "balanced" || saved.PolicySource != "file" || len(childGuardCalls) != 1 || childGuardCalls[0] != "balanced" {
		t.Fatalf("expected persisted policy override, saved=%+v calls=%v", saved, childGuardCalls)
	}
}
