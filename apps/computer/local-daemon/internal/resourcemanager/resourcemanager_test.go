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
	if node := flat[610]; node == nil || node.IsOrphan {
		t.Fatalf("settling op within 5s grace should NOT be marked orphan: %+v", node)
	}
	for _, orphanPID := range []int{620, 630, 640} {
		if node := flat[orphanPID]; node == nil || !node.IsOrphan || !node.CanKill {
			t.Fatalf("expected PID %d to be killable orphan, got %+v", orphanPID, node)
		}
	}
	if node := flat[640]; node.AttributionTier != 3 || node.WorkitemID != "workitem_42" {
		t.Fatalf("tier 3 orphan = %+v, want tier 3 workitem_42", node)
	}
	if node := flat[650]; node == nil || node.Category != CategoryParkedResidents || node.IsOrphan {
		t.Fatalf("parked resident node = %+v", node)
	}
	if snap.Summary.OrphanCount != 3 {
		t.Fatalf("orphan count = %d, want 3", snap.Summary.OrphanCount)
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
			return (pid == 801 || pid == 802) && gotStartNS == startNS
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
