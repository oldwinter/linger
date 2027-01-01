// Package restartresume coordinates L2 Restart-Resume Recovery across Room
// Meta chats, user-triggered Document Runs, and the shared Delegated Task gate.
package restartresume

import (
	"encoding/json"
	"errors"
	"time"
)

// Sentinel errors returned by restart-resume service operations.
var (
	ErrInvalid  = errors.New("restart resume input is invalid")
	ErrNotFound = errors.New("restart resume resource was not found")
	ErrConflict = errors.New("restart resume conflict")
)

// Persisted structured interruption causes recorded on sidecar recovery rows.
const (
	CauseProcessInterrupted   = "process_interrupted"
	CauseUpdateInstall        = "update_install"
	CauseCleanRestartUpdate   = "clean_restart_update"
	CauseForceSwitchUpdate    = "force_switch_update"
	CauseHostRestart          = "host_restart"
	CauseComputerUnavailable  = "computer_unavailable"
	CauseComputerDisconnected = "computer_disconnected"
	CauseManualQuit           = "manual_quit"
)

// Wire enum cause codes emitted in ClaimedAgentLocalRun.recovery_context.
const (
	PromptCauseProcessInterrupted = "process_interrupted"
	PromptCauseUpdateInstall      = "update_install"
	PromptCauseHostRestart        = "host_restart"
	PromptCauseManualResume       = "manual_resume"
)

// Structured shutdown cause hints reported by Desktop Shell before teardown.
const (
	ShutdownHintManualQuit         = "manual_quit"
	ShutdownHintCleanRestartUpdate = "clean_restart_update"
	ShutdownHintForceSwitchUpdate  = "force_switch_update"
)

// Lifecycle states persisted in agent_run_restart_recoveries.recovery_state.
const (
	StateScheduled            = "scheduled"
	StateResumed              = "resumed"
	StateStaleManualOnly      = "stale_manual_only"
	StateSuppressedManualQuit = "suppressed_manual_quit"
	StateSuppressedDisabled   = "suppressed_disabled"
	StateCapExhausted         = "cap_exhausted"
	StateExcluded             = "excluded"
	StateExpired              = "expired"
)

// Recovery origins tagging automatic restart recovery vs manual user resume.
const (
	OriginAutoRestart  = "auto_restart"
	OriginManualResume = "manual_resume"
)

// Structured suppression and exclusion reasons explaining why auto-resume did not run.
const (
	SuppressionManualQuit           = "manual_quit"
	SuppressionDisabled             = "disabled"
	SuppressionStale                = "stale"
	SuppressionAttemptCapReached    = "attempt_cap_reached"
	SuppressionFastCrash            = "fast_crash"
	SuppressionAlreadyReplied       = "already_replied"
	SuppressionOpenDecision         = "open_decision"
	SuppressionNonEligibleVis       = "non_eligible_visibility"
	SuppressionSuperseded           = "superseded"
	SuppressionUserCanceled         = "user_canceled"
	SuppressionExpired              = "expired"
	SuppressionContextInactive      = "context_inactive"
	SuppressionNonRecoverableError  = "non_recoverable_error"
	SuppressionActiveRunPresent     = "active_run_present"
	SuppressionNoInputs             = "no_inputs"
	SuppressionDelegatedTaskOwned   = "delegated_task_owned"
	SuppressionDocumentNotClaimable = "document_not_claimable"
)

// Default, min/max, timing, and budget constants for L2 restart-resume guardrails.
const (
	DefaultStalenessWindowMinutes  int32 = 20
	MinStalenessWindowMinutes      int32 = 5
	MaxStalenessWindowMinutes      int32 = 120
	DefaultMaxAutoAttempts         int32 = 2
	MinMaxAutoAttempts             int32 = 1
	MaxMaxAutoAttempts             int32 = 5
	DefaultMaxConcurrentResumes    int32 = 2
	MinMaxConcurrentResumes        int32 = 1
	MaxMaxConcurrentResumes        int32 = 4
	MaxConcurrentLocalModelResumes       = 1

	DefaultSettleWindow    = 20 * time.Second
	FastCrashThreshold     = 15 * time.Second
	ManualCTARetention     = 24 * time.Hour
	MaxCooldownWindow      = 5 * time.Minute
	DefaultStaggerFloor    = 3 * time.Second
	DefaultStaggerCeiling  = 5 * time.Second
	DefaultSweepInterval   = time.Minute
	DefaultSweepBatchLimit = 50

	ManualQuitHintTTL    = 24 * time.Hour
	UpdateRestartHintTTL = 15 * time.Minute
)

// Settings holds per-Tenant L2 restart-resume preferences.
type Settings struct {
	TenantID               string    `json:"tenant_id"`
	Enabled                bool      `json:"enabled"`
	StalenessWindowMinutes int32     `json:"staleness_window_minutes"`
	MaxAutoAttempts        int32     `json:"max_auto_attempts"`
	MaxConcurrentResumes   int32     `json:"max_concurrent_resumes"`
	ResumeAfterManualQuit  bool      `json:"resume_after_manual_quit"`
	UpdatedAt              time.Time `json:"updated_at"`
}

// DefaultSettings returns the owner-approved defaults for a Tenant without an
// explicit override row.
func DefaultSettings(tenantID string, now time.Time) Settings {
	if now.IsZero() {
		now = time.Now().UTC()
	}
	return Settings{
		TenantID:               tenantID,
		Enabled:                true,
		StalenessWindowMinutes: DefaultStalenessWindowMinutes,
		MaxAutoAttempts:        DefaultMaxAutoAttempts,
		MaxConcurrentResumes:   DefaultMaxConcurrentResumes,
		ResumeAfterManualQuit:  false,
		UpdatedAt:              now.UTC(),
	}
}

// SettingsUpdate carries optional partial updates to Settings.
type SettingsUpdate struct {
	Enabled                *bool
	StalenessWindowMinutes *int32
	MaxAutoAttempts        *int32
	MaxConcurrentResumes   *int32
	ResumeAfterManualQuit  *bool
}

// ShutdownHint records a structured Desktop shutdown intent persisted before
// local host teardown.
type ShutdownHint struct {
	ID         string    `json:"hint_id"`
	TenantID   string    `json:"tenant_id"`
	ComputerID string    `json:"computer_id,omitempty"`
	Cause      string    `json:"cause"`
	ReportedAt time.Time `json:"reported_at"`
	ExpiresAt  time.Time `json:"expires_at"`
}

// InterruptedRunObservation describes a Run that just transitioned to failed
// (from StartEpoch or FinishLocalRun), preserving its pre-termination updated_at
// so overnight StartEpoch runs never mask true staleness.
type InterruptedRunObservation struct {
	RunID                 string
	ContextKey            string
	Terminal              json.RawMessage
	PreTerminateUpdatedAt *time.Time
	StartedAt             *time.Time
	CreatedAt             *time.Time
}

// RecordResult reports how one interrupted Run was classified and recorded.
type RecordResult struct {
	contextKey        string
	Recorded          bool
	SourceRunID       string
	RootRunID         string
	RecoveryState     string
	SuppressionReason string
	InterruptedCause  string
	AttemptNumber     int32
	NextEligibleAt    *time.Time
}

// ManualResumeResult reports the outcome of POST /v1/rooms/:roomId/runs/:runId/resume.
type ManualResumeResult struct {
	SourceRunID    string
	Status         string // resumed | already_resumed | already_active | not_resumable
	ResumedRunID   string
	AgentActorID   string
	RecoveryOrigin string
}

// SweepStats summarizes one L2 recovery scheduler sweep pass.
type SweepStats struct {
	Expired    int
	Scanned    int
	Dispatched int
	Deferred   int
	Suppressed int
	Failed     int
}

// PromptCauseCode normalizes an internal interrupted cause + recovery origin
// into the closed structured enum accepted by Node Services recovery prompts.
func PromptCauseCode(origin, interruptedCause string) string {
	if origin == OriginManualResume {
		return PromptCauseManualResume
	}
	switch interruptedCause {
	case CauseUpdateInstall, CauseCleanRestartUpdate, CauseForceSwitchUpdate:
		return PromptCauseUpdateInstall
	case CauseHostRestart, CauseComputerUnavailable, CauseComputerDisconnected:
		return PromptCauseHostRestart
	default:
		return PromptCauseProcessInterrupted
	}
}
