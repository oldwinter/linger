package agentruntimestate

import (
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

var (
	ErrInvalid                 = errors.New("agent runtime state input is invalid")
	ErrNotFound                = errors.New("agent runtime state was not found")
	ErrConflict                = errors.New("agent runtime state conflict")
	ErrIdempotencyConflict     = errors.New("agent runtime request was repeated with different input")
	ErrFenced                  = errors.New("agent runtime context identity or Agent Service epoch is no longer authoritative")
	ErrInboxNotAuthorized      = errors.New("agent runtime context cannot receive this inbox")
	ErrRunnerReceiptRunSettled = fmt.Errorf("runner receipt Local Run is settled: %w", ErrFenced)
	ErrDependency              = errors.New("agent runtime state dependency failed")
	// ErrContextHasWaitingWork means a guarded suspend found queued/running Runs or unsettled steers.
	ErrContextHasWaitingWork = fmt.Errorf("agent runtime context has waiting work: %w", ErrConflict)
)

// ErrDaemonIdentityInUse means another Computer that was not removed already
// holds the Daemon Identity a Computer connected with.
var ErrDaemonIdentityInUse = fmt.Errorf("Daemon Identity is held by another Local Computer: %w", ErrConflict)

// ErrComputerDaemonMismatch means the requested Local Computer is already bound
// to a different Daemon Identity than the one presented.
var ErrComputerDaemonMismatch = fmt.Errorf("Local Computer is bound to another Daemon Identity: %w", ErrConflict)

// ErrContextTerminal reports an Execution Context that has reached a terminal
// state and can no longer accept prompt delivery state updates.
var ErrContextTerminal = fmt.Errorf("agent execution context is terminal: %w", ErrConflict)

// ErrRemoved means the Local Computer was removed and cannot be renewed.
var ErrRemoved = errors.New("Local Computer was removed")

type ContextRef struct {
	Kind       string `json:"kind"`
	AgentID    string `json:"agent_id"`
	TaskID     string `json:"task_id,omitempty"`
	RoomID     string `json:"room_id,omitempty"`
	DocumentID string `json:"document_id,omitempty"`
}

// Context is the persisted execution context and its resolved metadata.
type Context struct {
	Ref                     ContextRef    `json:"ref"`
	ContextKey              string        `json:"context_key"`
	TenantID                string        `json:"tenant_id"`
	AgentActorID            string        `json:"agent_actor_id"`
	RoomKind                string        `json:"room_kind,omitempty"`
	RoomChannelCapabilities []string      `json:"room_channel_capabilities,omitempty"`
	RoomChannel             string        `json:"room_channel,omitempty"`
	SideChatOfRoomID        string        `json:"side_chat_of_room_id,omitempty"`
	ForkedFromMessageID     string        `json:"forked_from_message_id,omitempty"`
	TaskSkills              []TaskSkill   `json:"task_skills,omitempty"`
	TaskThinkingEffort      string        `json:"task_thinking_effort,omitempty"`
	TaskWorktree            *TaskWorktree `json:"task_worktree,omitempty"`
	ReasoningEffortOverride string        `json:"reasoning_effort_override,omitempty"`
	MembershipEpochID       string        `json:"membership_epoch_id,omitempty"`
	TargetResidency         string        `json:"target_residency"`
	StateRevision           int64         `json:"state_revision"`
	NextInputSequence       int64         `json:"next_input_sequence"`
	TerminalReason          string        `json:"terminal_reason,omitempty"`
	TerminatedAt            *time.Time    `json:"terminated_at,omitempty"`
	// SharedTaskScope names the shared Task directory this Context reads
	// (Room Meta) or writes (alter_ego of a Meta-coordinated Task, including
	// cross-Agent specialist delegation within the same Sponsor).
	SharedTaskScope *SharedTaskScope `json:"shared_task_scope,omitempty"`
	// CompactionState holds durable periodic compaction progress when persisted.
	CompactionState *CompactionState `json:"compaction_state,omitempty"`
	// PromptDeliveryState holds lightweight SHA-256 watermarks of append-only
	// prompt deliveries confirmed in this Context's native session.
	PromptDeliveryState *PromptDeliveryState `json:"prompt_delivery_state,omitempty"`
	// LastClaimedRunID is the latest Local Run ID claimed on this Context's
	// active native session, cleared atomically when the Runtime Session clears.
	LastClaimedRunID string `json:"last_claimed_run_id,omitempty"`
}

// TaskSkill is the frozen Skill pointer shown to a Task's AlterEgo.
type TaskSkill struct {
	Name           string `json:"name"`
	Description    string `json:"description"`
	ThinkingEffort string `json:"thinking_effort,omitempty"`
}

// TaskWorktree is the frozen isolated Git worktree specification for a Task's AlterEgo.
type TaskWorktree struct {
	Enabled    bool   `json:"enabled"`
	BaseBranch string `json:"base_branch,omitempty"`
}

// CompactionState records durable periodic compaction cycle progress for an Execution Context.
type CompactionState struct {
	ThresholdPercent  *int    `json:"threshold_percent,omitempty"`
	ThresholdWindow   *int    `json:"threshold_window,omitempty"`
	PostTokens        *int    `json:"post_tokens,omitempty"`
	SucceededRuns     int     `json:"succeeded_runs"`
	PeriodStartedAtMs *int64  `json:"period_started_at_ms,omitempty"`
	LastRunAtMs       *int64  `json:"last_run_at_ms,omitempty"`
	NoticePending     bool    `json:"notice_pending"`
	NoticeMessageID   *string `json:"notice_message_id,omitempty"`
}

// PromptDeliveryState records lightweight SHA-256 watermarks of the latest
// append-only prompt deliveries confirmed in an Execution Context's session,
// plus resend flags when an ambiguous Run failure may have left unconfirmed
// state in native history.
type PromptDeliveryState struct {
	UserMemorySHA256               *string `json:"user_memory_sha256,omitempty"`
	ContextResourcesSHA256         *string `json:"context_resources_sha256,omitempty"`
	UserMemoryResendRequired       bool    `json:"user_memory_resend_required,omitempty"`
	ContextResourcesResendRequired bool    `json:"context_resources_resend_required,omitempty"`
	ConfirmedRunID                 *string `json:"confirmed_run_id,omitempty"`
}

type SharedTaskScope struct {
	Version      int    `json:"version"`
	TenantID     string `json:"tenant_id"`
	AgentID      string `json:"agent_id"`
	OriginRoomID string `json:"origin_room_id"`
	Role         string `json:"role"`
	TaskID       string `json:"task_id,omitempty"`
}

type EnsureContextInput struct {
	Ref             ContextRef `json:"ref"`
	TargetResidency string     `json:"target_residency"`
}

type EnsureContextResult struct {
	Created bool    `json:"created"`
	Context Context `json:"context"`
}

type ReconcileMetaContextsInput struct {
	Limit  int    `json:"limit"`
	Cursor string `json:"cursor,omitempty"`
}

type ReconcileMetaContextsResult struct {
	ExaminedCount      int      `json:"examined_count"`
	ExistingCount      int      `json:"existing_count"`
	CreatedCount       int      `json:"created_count"`
	CreatedContextKeys []string `json:"created_context_keys"`
	NextCursor         string   `json:"next_cursor,omitempty"`
}

// SetContextResidencyInput updates an Execution Context's target residency with CAS revision fencing.
type SetContextResidencyInput struct {
	ContextKey          string `json:"context_key"`
	ExpectedRevision    int64  `json:"expected_revision"`
	TargetResidency     string `json:"target_residency"`
	OnlyIfNoWaitingWork bool   `json:"only_if_no_waiting_work,omitempty"`
}

// FailUnavailableWaitingInput configures atomic settlement of aged waiting work on an unavailable runtime.
type FailUnavailableWaitingInput struct {
	ContextKey       string          `json:"context_key"`
	Epoch            string          `json:"epoch"`
	MinWaitMs        int64           `json:"min_wait_ms"`
	Error            string          `json:"error"`
	Failure          json.RawMessage `json:"failure"`
	SuspendIfEmpty   bool            `json:"suspend_if_empty"`
	MaxInputSequence *int64          `json:"max_input_sequence,omitempty"`
	AllowedInputIDs  []string        `json:"allowed_input_ids,omitempty"`
}

// WorkStateSnapshot captures a Context's waiting work from a single consistent
// PostgreSQL REPEATABLE READ snapshot.
type WorkStateSnapshot struct {
	HasPendingWork   bool
	NextQueuedRun    *QueuedRunPreview
	MessageSteers    []StoredRuntimeInput
	MaxInputSequence int64
	WaitingInputIDs  []string
}

// FailUnavailableWaitingResult reports the committed outcome of FailUnavailableWaiting.
type FailUnavailableWaitingResult struct {
	SkippedRunning        bool       `json:"skipped_running"`
	FailedRunIDs          []string   `json:"failed_run_ids"`
	SettledSteerCount     int        `json:"settled_steer_count"`
	RemainingWaitingCount int        `json:"remaining_waiting_count"`
	NextEligibleAt        *time.Time `json:"next_eligible_at,omitempty"`
	RetryAfterMs          *int64     `json:"retry_after_ms,omitempty"`
	Suspended             bool       `json:"suspended"`
	Context               *Context   `json:"context,omitempty"`
}

// SetContextCompactionStateInput replaces or clears periodic compaction state for an Execution Context.
type SetContextCompactionStateInput struct {
	ContextKey              string           `json:"context_key"`
	Epoch                   string           `json:"epoch"`
	CompactionState         *CompactionState `json:"compaction_state,omitempty"`
	ExpectedSessionRevision *int64           `json:"expected_session_revision,omitempty"`
}

// SetContextPromptDeliveryStateInput replaces or clears prompt delivery watermarks for an Execution Context.
type SetContextPromptDeliveryStateInput struct {
	ContextKey              string               `json:"context_key"`
	Epoch                   string               `json:"epoch"`
	PromptDeliveryState     *PromptDeliveryState `json:"prompt_delivery_state,omitempty"`
	ExpectedSessionRevision *int64               `json:"expected_session_revision,omitempty"`
}

type DeleteContextInput struct {
	ContextKey       string `json:"context_key"`
	ExpectedRevision int64  `json:"expected_revision"`
}

type RuntimeInput struct {
	InputID         string          `json:"input_id"`
	Payload         json.RawMessage `json:"payload"`
	SourceKind      string          `json:"source_kind"`
	SourceMessageID string          `json:"source_message_id,omitempty"`
	SourceInboxID   string          `json:"source_inbox_id,omitempty"`
}

type StoredRuntimeInput struct {
	RuntimeInput
	Sequence        int64           `json:"sequence"`
	Status          string          `json:"status"`
	SelectionResult json.RawMessage `json:"selection_result,omitempty"`
	SteerGroupID    string          `json:"steer_group_id,omitempty"`
	LocalRunID      string          `json:"local_run_id,omitempty"`
	SteerOutcome    string          `json:"steer_outcome,omitempty"`
	CreatedAt       time.Time       `json:"created_at"`
}

// ContextState is what accepting input committed to its Context. The Agent
// Service applies it to its record instead of reading the Context again.
type ContextState struct {
	StateRevision     int64  `json:"state_revision"`
	TargetResidency   string `json:"target_residency"`
	NextInputSequence int64  `json:"next_input_sequence"`
}

type AcceptTrustedNotificationInput struct {
	ContextKey      string       `json:"context_key"`
	Epoch           string       `json:"epoch"`
	ExecutionRunRef string       `json:"execution_run_ref"`
	Input           RuntimeInput `json:"input"`
}

type AcceptTrustedNotificationResult struct {
	Status       string `json:"status"`
	SteerGroupID string `json:"steer_group_id,omitempty"`
}

type SubmitTrustedTurnInput struct {
	ContextKey string         `json:"context_key"`
	Epoch      string         `json:"epoch"`
	Inputs     []RuntimeInput `json:"inputs"`
}

type SubmitTrustedTurnResult struct {
	RunID   string        `json:"run_id"`
	Created bool          `json:"created"`
	Context *ContextState `json:"context,omitempty"`
}

type LocalRun struct {
	CancellationRequested bool            `json:"cancellation_requested"`
	RunID                 string          `json:"run_id"`
	ContextKey            string          `json:"context_key"`
	Status                string          `json:"status"`
	AttemptCount          int             `json:"attempt_count"`
	InitialInputIDs       []string        `json:"initial_input_ids"`
	SteerInputIDs         []string        `json:"steer_input_ids"`
	Terminal              json.RawMessage `json:"terminal,omitempty"`
}

type ClaimLocalRunInput struct {
	ContextKey string `json:"context_key"`
	Epoch      string `json:"epoch"`
	// ClaimID names one claim, so a claim repeated after a lost response
	// receives the same Run.
	ClaimID string `json:"claim_id"`
}

type ClaimedLocalRun struct {
	CancellationRequested bool                 `json:"cancellation_requested"`
	RunID                 string               `json:"run_id"`
	AttemptCount          int                  `json:"attempt_count"`
	Inputs                []StoredRuntimeInput `json:"inputs"`
	// ProfileUpdate is the Agent's current profile when this Context's
	// Session started under an older one, returned with the claim
	// that first takes the Run.
	ProfileUpdate *ProfileUpdate `json:"profile_update,omitempty"`
	// ContinuesContext reports that the Context received input before this
	// Run's first input.
	ContinuesContext bool `json:"continues_context"`
	// ServesChat reports that a reclaimed Run serves a human chat, including a
	// steer already in the native session.
	ServesChat bool `json:"serves_chat,omitempty"`
	// BackgroundOnly reports that every input on a reclaimed Run remains
	// exclusively a background wake (routine or proactive).
	BackgroundOnly bool `json:"background_only,omitempty"`
	// RecentMessages carries up to five recent product messages preceding this
	// Run's first input when the Context has no persisted Runtime Session.
	RecentMessages *RecentMessages `json:"recent_messages,omitempty"`
	// ReasoningEffortOverride carries an optional per-Side-Chat reasoning effort
	// read atomically when this Local Run was claimed.
	ReasoningEffortOverride string `json:"reasoning_effort_override,omitempty"`
	// ModelOverride carries an optional per-Run model override from a fired
	// Routine, read atomically when this Local Run was claimed.
	ModelOverride string `json:"model_override,omitempty"`
	// FreshSession indicates the fired Routine requested an isolated clean
	// execution session without loading or overwriting the Room's persistent
	// Runtime Session history.
	FreshSession bool `json:"fresh_session,omitempty"`
	// ResultsToMode carries an optional per-Run output delivery mode from a
	// fired Routine ("room", "thread", "none"), read atomically on claim.
	ResultsToMode string `json:"results_to_mode,omitempty"`
	// RecoveryContext carries structured L2 restart-resume metadata when this
	// Run was created to recover an interrupted earlier Run.
	RecoveryContext *RunRecoveryContext `json:"recovery_context,omitempty"`
}

// RunRecoveryContext describes the structured L2 restart-resume metadata
// delivered to Node Services when claiming a recovery Run.
type RunRecoveryContext struct {
	Origin           string `json:"origin"`
	InterruptedCause string `json:"interrupted_cause"`
	AttemptNumber    int    `json:"attempt_number"`
	MaxAttempts      int    `json:"max_attempts"`
	RootRunID        string `json:"root_run_id"`
	SourceRunID      string `json:"source_run_id"`
}

// InterruptedRunEvent carries the pre-termination timestamps of a Run that
// transitioned to failed so L2 recovery can measure true staleness.
type InterruptedRunEvent struct {
	// PreviousEpochStart bounds the shutdown-hint skew window at epoch replacement.
	PreviousEpochStart    time.Time
	RunID                 string
	ContextKey            string
	Terminal              json.RawMessage
	PreTerminateUpdatedAt *time.Time
	StartedAt             *time.Time
	CreatedAt             *time.Time
}

// RecentMessage is one bounded product message preceding a fresh Run's first input.
type RecentMessage struct {
	MessageID  string    `json:"message_id"`
	Author     string    `json:"author"`
	AuthorKind string    `json:"author_kind"`
	Body       string    `json:"body"`
	Truncated  bool      `json:"truncated,omitempty"`
	CreatedAt  time.Time `json:"created_at"`
}

// RecentMessages holds the recent product-message slice and pagination cursor
// attached to a fresh Run claim.
type RecentMessages struct {
	InboxID    string          `json:"inbox_id"`
	Messages   []RecentMessage `json:"messages"`
	NextCursor string          `json:"next_cursor,omitempty"`
}

type ProfileUpdate struct {
	ConfigurationRevision int64  `json:"configuration_revision"`
	Name                  string `json:"name"`
	Instructions          string `json:"instructions"`
}

type ClaimLocalRunResult struct {
	Run *ClaimedLocalRun `json:"run,omitempty"`
}

type RequeueLocalRunInput struct {
	ContextKey string `json:"context_key"`
	Epoch      string `json:"epoch"`
	RunID      string `json:"run_id"`
}

type RuntimeSessionCheckpoint struct {
	ExpectedRevision      int64           `json:"expected_revision"`
	ProviderKind          string          `json:"provider_kind"`
	SchemaVersion         int64           `json:"schema_version"`
	Session               json.RawMessage `json:"session"`
	ThreadID              string          `json:"thread_id,omitempty"`
	ConfigurationRevision int64           `json:"configuration_revision"`
}

type RuntimeSession struct {
	RuntimeSessionCheckpoint
	Revision                        int64     `json:"revision"`
	UpdatedAt                       time.Time `json:"updated_at"`
	CompatibleConfigurationRevision int64     `json:"compatible_configuration_revision,omitempty"`
}

type ClearRuntimeSessionInput struct {
	ContextKey                           string `json:"context_key"`
	Epoch                                string `json:"epoch"`
	ConfigurationRevision                int64  `json:"configuration_revision"`
	ExpectedCurrentConfigurationRevision *int64 `json:"expected_current_configuration_revision,omitempty"`
	RecoveryReason                       string `json:"recovery_reason,omitempty"`
}

type ClearRuntimeSessionResult struct {
	Cleared bool `json:"cleared"`
}

type FinishLocalRunInput struct {
	ContextKey string                    `json:"context_key"`
	Epoch      string                    `json:"epoch"`
	RunID      string                    `json:"run_id"`
	Terminal   json.RawMessage           `json:"terminal"`
	Session    *RuntimeSessionCheckpoint `json:"session,omitempty"`
}

type FinishLocalRunResult struct {
	Run     LocalRun        `json:"run"`
	Session *RuntimeSession `json:"session,omitempty"`
}

type CancelLocalRunInput struct {
	ContextKey string `json:"context_key"`
	Epoch      string `json:"epoch"`
	RunID      string `json:"run_id"`
}

type CancelLocalRunResult struct {
	Status string `json:"status"`
}

type EnqueueSteerInput struct {
	ContextKey string `json:"context_key"`
	Epoch      string `json:"epoch"`
	GroupID    string `json:"group_id"`
}

type EnqueueSteerResult struct {
	RunID string `json:"run_id"`
}

type AssignSteerRunInput struct {
	ContextKey string `json:"context_key"`
	Epoch      string `json:"epoch"`
	GroupID    string `json:"group_id"`
	RunID      string `json:"run_id"`
}

type CompleteSteerInput struct {
	ContextKey string `json:"context_key"`
	Epoch      string `json:"epoch"`
	GroupID    string `json:"group_id"`
	RunID      string `json:"run_id"`
	Outcome    string `json:"outcome"`
}

type CheckpointSessionInput struct {
	ContextKey string                   `json:"context_key"`
	Epoch      string                   `json:"epoch"`
	Checkpoint RuntimeSessionCheckpoint `json:"checkpoint"`
}

// QueuedRunPreview identifies the next claimable queued Run and its initial source inbox IDs.
type QueuedRunPreview struct {
	RunID            string
	InitialSourceIDs []string
}

type OpenStatusInput struct {
	ContextKey       string   `json:"context_key"`
	Epoch            string   `json:"epoch"`
	LocalRunID       string   `json:"local_run_id"`
	InitialSourceIDs []string `json:"initial_source_ids"`
}

// OpenStatusResult names the Room that shows a Run's status; Opened is false
// when no Room may show it.
type OpenStatusResult struct {
	Opened bool   `json:"opened"`
	RoomID string `json:"room_id,omitempty"`
}

// OfferedPresentationEvent is one event of a batch with its idempotency key.
type OfferedPresentationEvent struct {
	CommandID string          `json:"command_id"`
	Event     json.RawMessage `json:"event"`
}

// OfferPresentationEventsInput is one ordered batch of a Run's events.
type OfferPresentationEventsInput struct {
	LocalRunID string                     `json:"local_run_id"`
	Events     []OfferedPresentationEvent `json:"events"`
}

type OfferPresentationEventResult struct {
	Accepted     bool  `json:"accepted"`
	EventOrdinal int64 `json:"event_ordinal"`
}
