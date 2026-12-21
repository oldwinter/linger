// Package resourcemanager implements deterministic LingerX process attribution,
// safe identity-locked process control, and host memory governance policies.
package resourcemanager

import (
	"context"
	"time"

	rmproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	rmtel "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
)

// Category constants classify LingerX-owned processes into stable buckets.
const (
	CategoryCoreEngine      = "core_engine"
	CategoryActiveTasks     = "active_tasks"
	CategoryParkedResidents = "parked_residents"
	CategoryLocalModels     = "local_models"
	CategoryOrphans         = "orphans"
)

// Role constants identify what a process does inside a LingerX tree.
const (
	RoleCore     = "core"
	RoleAgent    = "agent"
	RoleHarness  = "harness"
	RoleShell    = "shell"
	RoleBuild    = "build"
	RoleBrowser  = "browser"
	RoleResident = "resident"
	RoleModel    = "model"
	RoleOrphan   = "orphan"
	RoleHelper   = "helper"
)

// KillScope constants tell callers what safe control action applies to a node.
const (
	KillScopeNone      = "none"
	KillScopeTree      = "tree"
	KillScopeOperation = "operation"
	KillScopeModel     = "model"
)

// ActionName constants identify POST /v1/resources/actions commands.
const (
	ActionStopOperation      = "stop_operation"
	ActionTerminateTree      = "terminate_tree"
	ActionKillTree           = "kill_tree"
	ActionReapOrphans        = "reap_orphans"
	ActionEvictIdleResidents = "evict_idle_residents"
	ActionUnloadIdleModels   = "unload_idle_models"
	ActionOneClickRelief     = "one_click_relief"
)

// ActiveOperation describes a live daemon Operation for attribution.
type ActiveOperation struct {
	OperationID string
	AgentID     string
	RunnerID    string
	RuntimeType string
	TenantID    string
	QueueWaitMs uint64
}

// LiveResident describes any live provider resident process (either parked idle
// or currently leased to an active Operation).
type LiveResident struct {
	PID          int
	Provider     string
	AgentID      string
	ContextKey   string
	LineageOpID  string
	ConsumerOpID string
	RuntimeHome  string
	Parked       bool
	Prestart     bool
}

// LoadedModel describes a loaded local LLM, speech, or TTS model engine.
type LoadedModel struct {
	ModelID     string `json:"model_id"`
	Name        string `json:"name"`
	Kind        string `json:"kind"` // "llm", "stt", "tts", "multimodal"
	Engine      string `json:"engine"`
	MemoryBytes int64  `json:"memory_bytes"`
	State       string `json:"state"`
	CanUnload   bool   `json:"can_unload"`
}

// ModelUnloadReport summarizes a safe idle model unload execution.
type ModelUnloadReport struct {
	Requested      int
	Confirmed      int
	SkippedBusy    int
	Failed         int
	ReclaimedBytes int64
	Failures       []ActionFailure
}

// HostMemoryPolicyHook applies pressure policy updates to the running Daemon.
type HostMemoryPolicyHook func(staggerEnabled bool, swapWarnBytes, swapCritBytes int64, ramWarnPct, ramCritPct float64)

// Dependencies wires Resource Manager to the enclosing Daemon and OS hooks.
type Dependencies struct {
	StateDirectory              string
	DaemonPID                   int
	DaemonInstanceID            string
	SampleHostMemory            func() rmtel.HostMemorySnapshot
	SampleHostExtras            func() hostExtras
	ActiveOperations            func() []ActiveOperation
	IsRecentlyFinishedOp        func(opID string, now time.Time, grace time.Duration) bool
	CancelOperation             func(opID, reason string) (bool, rmproc.ReapReport, error)
	LoadedModels                func() []LoadedModel
	UnloadIdleModels            func(ctx context.Context, modelID string) (int, int64, error)
	UnloadIdleModelsDetailed    func(ctx context.Context, modelID string) ModelUnloadReport
	EvictIdleResidents          func(reason string) (int, error)
	EvictIdleResidentsDetailed  func(reason string) (requested int, confirmed int, err error)
	ParkedResidentCount         func() int
	ParkedResidentOpIDs         func() map[string]bool
	ParkedResidentHomes         func() []string
	LiveResidents               func() []LiveResident
	TrackedLineageEntries       func() []rmproc.TrackedLineageEntry
	SnapshotTrackedLineageWith  func(fn func(entries []rmproc.TrackedLineageEntry))
	ResolveDefaultChildGuard    func() string
	ApplyChildGuardPolicy       func(mode string)
	ApplyResidentTTL            func(ttl time.Duration)
	ApplyResidentCap            func(limit int)
	ApplyPressurePolicy         HostMemoryPolicyHook
	ScanHostProcesses           func() ([]rawOSProcess, error)
	InspectLiveProcess          func(pid int) (rawOSProcess, bool)
	IsPIDAlive                  func(pid int) bool
	LookupSingleProcess         func(pid int) (startNS int64, startToken string, memBytes int64, ok bool)
	VerifyProcessIdentity       func(pid int, startTimeNS int64) bool
	ProbeProcessIdentity        func(pid int, startTimeNS int64) rmproc.ProcessProbeStatus
	SignalProcess               func(pid int, force bool) error
	SignalVerifiedProcess       func(pid int, startTimeNS int64, force bool, revalidate func() bool) error
	SignalVerifiedProcessAtomic func(pid int, startTimeNS int64, force bool, runCritical func(send func() error) error) error
	PruneDeadLineage            func(entries []rmproc.TrackedLineageEntry)
	Now                         func() time.Time
}

type hostExtras struct {
	SwapTotalBytes  int64
	CompressedBytes int64
	LoadAvg         [3]float64
	CPUCores        int
}

// HealthSummary is returned by GET /v1/resources/health using zero process scans.
type HealthSummary struct {
	SampledAtMs              int64      `json:"sampled_at_ms"`
	HostMemoryPressure       string     `json:"host_memory_pressure"`
	HostRAMTotalBytes        int64      `json:"host_ram_total_bytes"`
	HostRAMAvailableBytes    int64      `json:"host_ram_available_bytes"`
	HostRAMUsedBytes         int64      `json:"host_ram_used_bytes"`
	HostSwapUsedBytes        int64      `json:"host_swap_used_bytes"`
	HostSwapTotalBytes       int64      `json:"host_swap_total_bytes"`
	HostCompressedBytes      int64      `json:"host_compressed_bytes"`
	LoadAvg                  [3]float64 `json:"load_avg"`
	ActiveOperationsCount    int        `json:"active_operations_count"`
	ParkedResidentsCount     int        `json:"parked_residents_count"`
	LoadedModelsCount        int        `json:"loaded_models_count"`
	KnownOrphanCount         int        `json:"known_orphan_count"`
	KnownOrphanBytes         int64      `json:"known_orphan_bytes"`
	ReclaimableEstimateBytes int64      `json:"reclaimable_estimate_bytes"`
	BackpressureActive       bool       `json:"backpressure_active"`
	DaemonPID                int        `json:"daemon_pid"`
	DaemonInstanceID         string     `json:"daemon_instance_id"`
	DaemonStartedAtMs        int64      `json:"daemon_started_at_ms,omitempty"`
}

// HostMetrics carries host-level memory and CPU metrics in full snapshots.
type HostMetrics struct {
	Platform           string     `json:"platform"`
	RAMTotalBytes      int64      `json:"ram_total_bytes"`
	RAMUsedBytes       int64      `json:"ram_used_bytes"`
	RAMAvailableBytes  int64      `json:"ram_available_bytes"`
	CompressedBytes    int64      `json:"compressed_bytes"`
	SwapUsedBytes      int64      `json:"swap_used_bytes"`
	SwapTotalBytes     int64      `json:"swap_total_bytes"`
	MemoryPressure     string     `json:"memory_pressure"`
	BackpressureActive bool       `json:"backpressure_active"`
	LoadAvg            [3]float64 `json:"load_avg"`
	CPUCores           int        `json:"cpu_cores"`
}

// SnapshotSummary aggregates memory and counts across LingerX categories.
type SnapshotSummary struct {
	TotalLingerXMemoryBytes  int64 `json:"total_lingerx_memory_bytes"`
	ActiveTasksBytes         int64 `json:"active_tasks_bytes"`
	LocalModelsBytes         int64 `json:"local_models_bytes"`
	ParkedResidentsBytes     int64 `json:"parked_residents_bytes"`
	CoreEngineBytes          int64 `json:"core_engine_bytes"`
	OrphanBytes              int64 `json:"orphan_bytes"`
	ReclaimableEstimateBytes int64 `json:"reclaimable_estimate_bytes"`
	ActiveOperationsCount    int   `json:"active_operations_count"`
	OrphanCount              int   `json:"orphan_count"`
	ParkedResidentsCount     int   `json:"parked_residents_count"`
	LoadedModelsCount        int   `json:"loaded_models_count"`
	TotalProcessCount        int   `json:"total_process_count"`
}

// ResourceGroup summarizes one top-level category for both views.
type ResourceGroup struct {
	ID           string `json:"id"`
	MemoryBytes  int64  `json:"memory_bytes"`
	ProcessCount int    `json:"process_count"`
	OrphanCount  int    `json:"orphan_count"`
}

// TaskResourceEntry aggregates an active Operation's entire process subtree.
type TaskResourceEntry struct {
	OperationID        string  `json:"operation_id"`
	AgentID            string  `json:"agent_id"`
	WorkitemID         string  `json:"workitem_id,omitempty"`
	RuntimeType        string  `json:"runtime_type"`
	ElapsedMs          int64   `json:"elapsed_ms"`
	SubtreeMemoryBytes int64   `json:"subtree_memory_bytes"`
	CPUPct             float64 `json:"cpu_pct"`
	ProcessCount       int     `json:"process_count"`
	RootPIDs           []int   `json:"root_pids"`
	Staggered          bool    `json:"staggered"`
}

// PIDMetric reports live OS memory and CPU usage for a requested same-UID PID
// (such as a local core service managed outside the daemon tree).
type PIDMetric struct {
	PID         int     `json:"pid"`
	StartTimeNS int64   `json:"start_time_ns,string"`
	MemoryBytes int64   `json:"memory_bytes"`
	CPUPct      float64 `json:"cpu_pct"`
	ElapsedMs   int64   `json:"elapsed_ms"`
}

// ProcessNode represents one attributed LingerX-owned OS process in the tree.
type ProcessNode struct {
	PID                int           `json:"pid"`
	PPID               int           `json:"ppid"`
	PGID               int           `json:"pgid"`
	StartTimeNS        int64         `json:"start_time_ns,string"`
	Name               string        `json:"name"`
	BinaryName         string        `json:"binary_name,omitempty"`
	Role               string        `json:"role"`
	Category           string        `json:"category"`
	AttributionTier    int           `json:"attribution_tier"`
	OwnershipSource    string        `json:"ownership_source,omitempty"`
	CommandSummary     string        `json:"command_summary"`
	OperationID        string        `json:"operation_id,omitempty"`
	AgentID            string        `json:"agent_id,omitempty"`
	WorkitemID         string        `json:"workitem_id,omitempty"`
	RuntimeType        string        `json:"runtime_type,omitempty"`
	MemoryBytes        int64         `json:"memory_bytes"`
	SubtreeMemoryBytes int64         `json:"subtree_memory_bytes"`
	CPUPct             float64       `json:"cpu_pct"`
	ElapsedMs          int64         `json:"elapsed_ms"`
	IsOrphan           bool          `json:"is_orphan"`
	CanKill            bool          `json:"can_kill"`
	KillScope          string        `json:"kill_scope"`
	Children           []ProcessNode `json:"children,omitempty"`
}

// ResourceSnapshot is returned by GET /v1/resources/snapshot on demand.
type ResourceSnapshot struct {
	SampledAtMs     int64                `json:"sampled_at_ms"`
	Host            HostMetrics          `json:"host"`
	Summary         SnapshotSummary      `json:"summary"`
	Groups          []ResourceGroup      `json:"groups"`
	Tasks           []TaskResourceEntry  `json:"tasks"`
	Models          []LoadedModel        `json:"models"`
	Processes       []ProcessNode        `json:"processes"`
	Policy          ResourcePolicy       `json:"policy"`
	ExtraPIDMetrics map[string]PIDMetric `json:"extra_pid_metrics,omitempty"`
}

// ResourcePolicy stores user-tunable Phase 1 + Phase 2 governance knobs.
type ResourcePolicy struct {
	ChildResourceGuard     string  `json:"child_resource_guard"` // "balanced" | "conservative" | "off"
	PressureStaggerEnabled bool    `json:"pressure_stagger_enabled"`
	SwapWarningGB          float64 `json:"swap_warning_gb"`
	SwapCriticalGB         float64 `json:"swap_critical_gb"`
	RAMWarningAvailPct     int     `json:"ram_warning_avail_pct"`
	RAMCriticalAvailPct    int     `json:"ram_critical_avail_pct"`
	ResidentIdleTTLMinutes int     `json:"resident_idle_ttl_minutes"`
	SharedResidentIdleCap  int     `json:"shared_resident_idle_cap"`
	UpdatedAtMs            int64   `json:"updated_at_ms"`
	PolicySource           string  `json:"policy_source,omitempty"` // "default" | "env" | "file"
}

// ActionRequest configures POST /v1/resources/actions.
type ActionRequest struct {
	Action      string `json:"action"`
	OperationID string `json:"operation_id,omitempty"`
	PID         int    `json:"pid,omitempty"`
	StartTimeNS int64  `json:"start_time_ns,string,omitempty"`
	ModelID     string `json:"model_id,omitempty"`
}

// ActionFailure details why one target failed inside an action execution.
type ActionFailure struct {
	Target string `json:"target,omitempty"`
	Code   string `json:"code"`
	Reason string `json:"reason,omitempty"`
}

// ActionResult reports the outcome of POST /v1/resources/actions.
type ActionResult struct {
	OK                     bool            `json:"ok"`
	Partial                bool            `json:"partial,omitempty"`
	Action                 string          `json:"action"`
	RequestedCount         int             `json:"requested_count"`
	ConfirmedCount         int             `json:"confirmed_count"`
	FailedCount            int             `json:"failed_count"`
	AffectedCount          int             `json:"affected_count"`
	ReclaimedBytesEstimate int64           `json:"reclaimed_bytes_estimate"`
	OrphansReaped          int             `json:"orphans_reaped,omitempty"`
	ResidentsEvicted       int             `json:"residents_evicted,omitempty"`
	ModelsUnloaded         int             `json:"models_unloaded,omitempty"`
	MessageKey             string          `json:"message_key,omitempty"`
	Message                string          `json:"message,omitempty"`
	ErrorCode              string          `json:"error_code,omitempty"`
	Failures               []ActionFailure `json:"failures,omitempty"`
}

type rawOSProcess struct {
	PID            int
	PPID           int
	PGID           int
	UID            uint32
	StartTimeNS    int64
	StartToken     string
	Name           string
	ExecPath       string
	Args           []string
	Env            map[string]string
	EnvReadFailed  bool
	EnvTagConflict bool
	CWD            string
	MemoryBytes    int64
	CPUTimeNS      uint64
}
