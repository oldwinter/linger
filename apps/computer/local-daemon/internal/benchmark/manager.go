package benchmark

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

const (
	// ErrorCodeAlreadyRunning indicates another 4-axis benchmark is already executing on this host.
	ErrorCodeAlreadyRunning = "LOCAL_BENCHMARK_ALREADY_RUNNING"
	// ErrorCodeInvalid indicates malformed benchmark start arguments.
	ErrorCodeInvalid = "LOCAL_BENCHMARK_INVALID"
	// ErrorCodeModelNotLoaded indicates the target model is not currently loaded on loopback.
	ErrorCodeModelNotLoaded = "LOCAL_BENCHMARK_MODEL_NOT_LOADED"
	// ErrorCodeMemoryPressure indicates host memory pressure is critical so starting a benchmark risks OOM.
	ErrorCodeMemoryPressure = "LOCAL_BENCHMARK_MEMORY_PRESSURE"
	// ErrorCodeNotRunning indicates cancel was requested when no benchmark run is active.
	ErrorCodeNotRunning = "LOCAL_BENCHMARK_NOT_RUNNING"

	defaultManagerRunTimeout = 8 * time.Minute
)

// ManagerError carries a structured control-plane refusal code.
type ManagerError struct {
	Code    string
	Message string
}

func (e *ManagerError) Error() string {
	if e == nil {
		return ""
	}
	if e.Message == "" {
		return e.Code
	}
	return e.Message
}

// RunState describes the lifecycle state of a single-flight local benchmark.
type RunState string

// Supported single-flight local benchmark run states.
const (
	RunStateIdle      RunState = "idle"
	RunStateRunning   RunState = "running"
	RunStateCompleted RunState = "completed"
	RunStateCancelled RunState = "cancelled"
	RunStateFailed    RunState = "failed"
)

// RunStatus is the JSON-serializable status snapshot returned to Daemon RPC callers.
type RunStatus struct {
	RunID             string                `json:"run_id,omitempty"`
	State             RunState              `json:"state"`
	Phase             string                `json:"phase"`
	ProgressPct       int                   `json:"progress_pct"`
	ModelID           string                `json:"model_id,omitempty"`
	ModelName         string                `json:"model_name,omitempty"`
	Engine            string                `json:"engine,omitempty"`
	Quant             string                `json:"quant,omitempty"`
	StartedAt         string                `json:"started_at,omitempty"`
	FinishedAt        string                `json:"finished_at,omitempty"`
	ErrorCode         string                `json:"error_code,omitempty"`
	ErrorMessage      string                `json:"error_message,omitempty"`
	Report            *Report               `json:"report,omitempty"`
	SubmissionPayload *AnonymizedSubmission `json:"submission_payload,omitempty"`
}

// StartRequest specifies one single-flight benchmark execution request.
type StartRequest struct {
	RunConfig
	ModelName       string
	OptInSubmission bool
}

// Manager supervises single-flight 4-axis local benchmark runs so two benchmarks
// can never run concurrently and OOM the host.
type Manager struct {
	mu           sync.Mutex
	runner       *Runner
	now          func() time.Time
	runTimeout   time.Duration
	seq          uint64
	activeRunID  string
	activeCancel context.CancelFunc
	status       RunStatus
}

// NewManager creates a single-flight Manager backed by runner.
func NewManager(runner *Runner, now func() time.Time) *Manager {
	if runner == nil {
		runner = NewRunner(RunnerOptions{})
	}
	if now == nil {
		now = time.Now
	}
	return &Manager{
		runner:     runner,
		now:        now,
		runTimeout: defaultManagerRunTimeout,
		status: RunStatus{
			State:       RunStateIdle,
			Phase:       "idle",
			ProgressPct: 0,
		},
	}
}

// SetRunner replaces the underlying Runner (primarily for tests or late telemetry wiring).
func (m *Manager) SetRunner(runner *Runner) {
	if m == nil || runner == nil {
		return
	}
	m.mu.Lock()
	m.runner = runner
	m.mu.Unlock()
}

// Status returns a deep-enough immutable copy of the current or latest run status.
func (m *Manager) Status() RunStatus {
	if m == nil {
		return RunStatus{State: RunStateIdle, Phase: "idle"}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return cloneRunStatus(m.status)
}

// Start launches a new single-flight 4-axis benchmark run in the background.
// Returns ManagerError(ErrorCodeAlreadyRunning) if a run is already active.
func (m *Manager) Start(req StartRequest) (RunStatus, error) {
	if m == nil {
		return RunStatus{}, &ManagerError{Code: ErrorCodeInvalid, Message: "benchmark manager is unavailable"}
	}
	if strings.TrimSpace(req.ModelID) == "" {
		return RunStatus{}, &ManagerError{Code: ErrorCodeInvalid, Message: "model_id is required"}
	}
	if _, err := ParseLoopbackEndpoint(req.EndpointURL); err != nil {
		return RunStatus{}, &ManagerError{Code: ErrorCodeModelNotLoaded, Message: "target model has no reachable loopback endpoint"}
	}

	m.mu.Lock()
	if m.activeRunID != "" {
		m.mu.Unlock()
		return RunStatus{}, &ManagerError{
			Code:    ErrorCodeAlreadyRunning,
			Message: "a local benchmark run is already in progress on this computer",
		}
	}
	m.seq++
	now := m.now().UTC()
	runID := fmt.Sprintf("bench-%d-%d", now.UnixMilli(), m.seq)
	runCtx, cancel := context.WithTimeout(context.Background(), m.runTimeout)
	m.activeRunID = runID
	m.activeCancel = cancel
	runner := m.runner

	modelName := strings.TrimSpace(req.ModelName)
	if modelName == "" {
		modelName = strings.TrimSpace(req.ModelID)
	}
	m.status = RunStatus{
		RunID:       runID,
		State:       RunStateRunning,
		Phase:       "starting",
		ProgressPct: 5,
		ModelID:     strings.TrimSpace(req.ModelID),
		ModelName:   modelName,
		Engine:      strings.TrimSpace(req.Engine),
		Quant:       strings.TrimSpace(req.Quant),
		StartedAt:   now.Format(time.RFC3339),
	}
	initial := cloneRunStatus(m.status)
	m.mu.Unlock()

	cfg := req.RunConfig
	cfg.OnProgress = func(phase string, pct int) {
		m.mu.Lock()
		if m.activeRunID == runID && m.status.State == RunStateRunning {
			m.status.Phase = phase
			m.status.ProgressPct = max(0, min(100, pct))
		}
		m.mu.Unlock()
	}

	go func() {
		defer cancel()
		report, err := runner.Run(runCtx, cfg)
		finishedAt := m.now().UTC().Format(time.RFC3339)

		m.mu.Lock()
		defer m.mu.Unlock()
		if m.activeRunID == runID {
			m.activeRunID = ""
			m.activeCancel = nil
		}
		if m.status.RunID != runID {
			return
		}
		if err != nil {
			m.status.FinishedAt = finishedAt
			if errors.Is(err, context.Canceled) || runCtx.Err() == context.Canceled {
				m.status.State = RunStateCancelled
				m.status.Phase = "cancelled"
				m.status.ErrorCode = "CANCELLED"
				m.status.ErrorMessage = "Benchmark run was cancelled."
				return
			}
			m.status.State = RunStateFailed
			m.status.Phase = "failed"
			if errors.Is(err, context.DeadlineExceeded) || runCtx.Err() == context.DeadlineExceeded {
				m.status.ErrorCode = "TIMEOUT"
				m.status.ErrorMessage = "Benchmark run timed out."
			} else {
				m.status.ErrorCode = "BENCHMARK_FAILED"
				m.status.ErrorMessage = err.Error()
			}
			return
		}

		reportCopy := report
		m.status.State = RunStateCompleted
		m.status.Phase = "completed"
		m.status.ProgressPct = 100
		m.status.FinishedAt = finishedAt
		m.status.Report = &reportCopy
		if req.OptInSubmission {
			if sub, subErr := BuildAnonymizedSubmission(report, SubmissionOptions{OptIn: true}); subErr == nil {
				subCopy := sub
				m.status.SubmissionPayload = &subCopy
			}
		}
	}()

	return initial, nil
}

// Cancel requests cancellation of the active benchmark run (optionally matching runID).
func (m *Manager) Cancel(runID string) (RunStatus, error) {
	if m == nil {
		return RunStatus{}, &ManagerError{Code: ErrorCodeNotRunning, Message: "no benchmark is running"}
	}
	trimmedID := strings.TrimSpace(runID)
	m.mu.Lock()
	if m.activeRunID == "" || m.activeCancel == nil {
		m.mu.Unlock()
		return RunStatus{}, &ManagerError{Code: ErrorCodeNotRunning, Message: "no active benchmark run to cancel"}
	}
	if trimmedID != "" && trimmedID != m.activeRunID {
		m.mu.Unlock()
		return RunStatus{}, &ManagerError{Code: ErrorCodeNotRunning, Message: "requested run_id is not currently running"}
	}
	cancel := m.activeCancel
	m.status.State = RunStateCancelled
	m.status.Phase = "cancelled"
	m.status.FinishedAt = m.now().UTC().Format(time.RFC3339)
	m.status.ErrorCode = "CANCELLED"
	m.status.ErrorMessage = "Benchmark run was cancelled."
	snap := cloneRunStatus(m.status)
	m.mu.Unlock()

	cancel()
	return snap, nil
}

// Close cancels any active benchmark run cleanly during Daemon shutdown.
func (m *Manager) Close() {
	if m == nil {
		return
	}
	m.mu.Lock()
	cancel := m.activeCancel
	m.activeRunID = ""
	m.activeCancel = nil
	m.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func cloneRunStatus(s RunStatus) RunStatus {
	out := s
	if s.Report != nil {
		r := *s.Report
		if len(r.Badges) > 0 {
			r.Badges = append([]Badge(nil), r.Badges...)
		}
		if len(r.Endurance.Windows) > 0 {
			r.Endurance.Windows = append([]EnduranceWindow(nil), r.Endurance.Windows...)
		}
		if len(r.AgentProbe.Cases) > 0 {
			r.AgentProbe.Cases = append([]AgentProbeCaseResult(nil), r.AgentProbe.Cases...)
		}
		out.Report = &r
	}
	if s.SubmissionPayload != nil {
		sub := *s.SubmissionPayload
		out.SubmissionPayload = &sub
	}
	return out
}
