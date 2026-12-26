package reminder

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/eventupgrade"
)

const (
	maxNameRunes   = 120
	maxPromptRunes = 50000
	// MaxRemindersPerRoom bounds a Room's Routines: recurring ones while they
	// exist and one-shot ones until they fire.
	MaxRemindersPerRoom = 100
	maxRemindersPerRoom = MaxRemindersPerRoom
	defaultListLimit    = 50
	maxListLimit        = 100
)

var (
	ErrNotFound            = errors.New("reminder resource not found")
	ErrInvalid             = errors.New("reminder command is invalid")
	ErrConflict            = errors.New("reminder state conflict")
	ErrForbidden           = errors.New("reminder capability forbidden")
	ErrSystemManaged       = fmt.Errorf("%w: system-managed routine", ErrForbidden)
	ErrIdempotencyConflict = errors.New("reminder idempotency key reused")
	ErrLimitReached        = errors.New("room reminder limit reached")
	ErrMentionInvalid      = fmt.Errorf("%w: mention", ErrInvalid)
	// ErrIntervalInvalid is a repeat interval outside 10 to 10080 minutes or not
	// a multiple of 10 minutes.
	ErrIntervalInvalid = fmt.Errorf("%w: interval", ErrInvalid)
	// ErrCronInvalid is a malformed or unschedulable 5-field cron expression.
	ErrCronInvalid = fmt.Errorf("%w: cron", ErrInvalid)
	// ErrRRuleInvalid is a malformed or unschedulable RFC 5545 RRULE expression.
	ErrRRuleInvalid = fmt.Errorf("%w: rrule", ErrInvalid)
	// ErrRRuleExhausted reports that an RRULE has no remaining future occurrences
	// (COUNT or UNTIL reached).
	ErrRRuleExhausted = fmt.Errorf("%w: rrule exhausted", ErrRRuleInvalid)
	// ErrWaitEventInvalid is a malformed once_wait event specification.
	ErrWaitEventInvalid = fmt.Errorf("%w: once_wait", ErrInvalid)
	// ErrEventRuleInvalid is a malformed event_listener rule specification.
	ErrEventRuleInvalid = fmt.Errorf("%w: event_rules", ErrInvalid)
	// ErrWatchPRInvalid is a malformed composite watch-pr specification.
	ErrWatchPRInvalid = fmt.Errorf("%w: watch_pr", ErrInvalid)
	// ErrModelOverrideInvalid is an invalid model_override identifier.
	ErrModelOverrideInvalid = fmt.Errorf("%w: model_override", ErrInvalid)
	// ErrPrecheckInvalid is an invalid precheck_command specification.
	ErrPrecheckInvalid = fmt.Errorf("%w: precheck_command", ErrInvalid)
	// ErrWorkItemNotFound reports that a linked work_item_id does not exist or is
	// not accessible to the caller within the same Tenant.
	ErrWorkItemNotFound = fmt.Errorf("%w: work_item_id", ErrNotFound)
	// ErrReasoningEffortInvalid reports a reasoning_effort_override outside low|medium|high|xhigh.
	ErrReasoningEffortInvalid = fmt.Errorf("%w: reasoning_effort_override", ErrInvalid)
	// ErrMissedRunGraceInvalid reports a missed_run_grace_minutes value outside 1..10080.
	ErrMissedRunGraceInvalid = fmt.Errorf("%w: missed_run_grace_minutes", ErrInvalid)
	// ErrOrchestrationModeInvalid reports an invalid runs_in_mode, results_to_mode,
	// or unsupported combination of orchestration modes and target Room.
	ErrOrchestrationModeInvalid = fmt.Errorf("%w: orchestration mode", ErrInvalid)
	// ErrExternalDeliveryInvalid reports a malformed external results_to target.
	ErrExternalDeliveryInvalid = fmt.Errorf("%w: external results_to target", ErrOrchestrationModeInvalid)
	// ErrExternalDeliveryForbidden reports that the caller does not own or have
	// active authorization for the target external channel or Linear connection.
	ErrExternalDeliveryForbidden = fmt.Errorf("%w: external results_to target is not owned or authorized", ErrForbidden)
	// ErrWebhookRevoked reports that the webhook endpoint behind queued data is
	// deleted, disabled, or no longer owned by the Human.
	ErrWebhookRevoked = errors.New("webhook endpoint is no longer authorized")
	// ErrTemplateAgentUnavailable is a template copy whose Agent is not active,
	// so the copy cannot run or be enabled now.
	ErrTemplateAgentUnavailable = fmt.Errorf("%w: template Agent unavailable", ErrConflict)
	// ErrAppListener is a change other than pause or resume to an app listener
	// Routine. Its install sweep would put a deleted one back, so it goes only
	// when the Human revokes AnotherMe's access to the app.
	ErrAppListener = errors.New("an app listener Routine can only be paused or resumed")
	// ErrRoomArchived reports a Routine write or manual run against an archived Room.
	ErrRoomArchived = errors.New("restore this Room before managing or running Routines")
	// ErrNoEventUpgradeAvailable reports that a Routine is not eligible for an
	// advised Schedule-to-Event upgrade against current connected sources.
	ErrNoEventUpgradeAvailable = fmt.Errorf("%w: no eligible event upgrade available", ErrConflict)
	// ErrNoEventUpgradeRollback reports that a Routine has no saved pre-upgrade
	// polling cadence snapshot to roll back to.
	ErrNoEventUpgradeRollback = fmt.Errorf("%w: no event upgrade rollback snapshot available", ErrConflict)
)

// Schedule is the Agent-facing Routine schedule shape.
type Schedule struct {
	Kind            string
	Time            string
	Timezone        string
	Weekdays        []string
	IntervalMinutes *int
	IntervalHours   *int
	// RunAt is the one moment a "once" Routine fires, or the deadline of a
	// "once_wait" Routine.
	RunAt *time.Time
	// CronExpression is a standard 5-field cron expression for "cron" Routines.
	CronExpression string
	// RRule is a practical RFC 5545 recurrence rule for "rrule" Routines.
	RRule string
	// WaitEventSource, WaitEventKey, and WaitEventKinds configure a "once_wait"
	// Routine that fires on the first matching event or at RunAt, whichever comes
	// first.
	WaitEventSource string
	WaitEventKey    string
	WaitEventKinds  []string
	// EventRules configures a persistent "event_listener" Routine (1-8 OR rules).
	EventRules []EventRule
}

type Authority struct {
	TenantID         string
	RoomID           string
	ActorID          string
	Archived         bool
	Principal        *agentcredential.Principal
	IsTaskContext    bool
	ExternalNonOwner bool
}

// Cadence is the persisted Routine schedule shape.
type Cadence struct {
	Kind            string      `json:"kind"`
	Timezone        string      `json:"timezone"`
	Hour            *int        `json:"hour,omitempty"`
	Minute          *int        `json:"minute,omitempty"`
	Weekdays        []string    `json:"weekdays,omitempty"`
	IntervalMinutes *int        `json:"interval_minutes,omitempty"`
	RunAt           *time.Time  `json:"run_at,omitempty"`
	CronExpression  string      `json:"cron_expression,omitempty"`
	RRule           string      `json:"rrule,omitempty"`
	RRuleDTStart    *time.Time  `json:"rrule_dtstart,omitempty"`
	RRuleFireCount  int         `json:"rrule_fire_count,omitempty"`
	WaitEventSource string      `json:"wait_event_source,omitempty"`
	WaitEventKey    string      `json:"wait_event_key,omitempty"`
	WaitEventKinds  []string    `json:"wait_event_kinds,omitempty"`
	EventRules      []EventRule `json:"event_rules,omitempty"`
}

// PrecheckResult reports the outcome of running a Routine's precheck command.
type PrecheckResult struct {
	RejectedByPolicy bool
	Passed           bool
	ExitCode         int
	Detail           string
	Output           string
}

// PrecheckRunner runs a Routine's optional precheck command before waking an
// Agent. Returning Passed=false records skipped_precheck without waking any
// Agent.
type PrecheckRunner func(ctx context.Context, routine Reminder) (PrecheckResult, error)

// Supported Routine reasoning effort overrides.
const (
	ReasoningEffortLow    = "low"
	ReasoningEffortMedium = "medium"
	ReasoningEffortHigh   = "high"
	ReasoningEffortXHigh  = "xhigh"
)

// Supported Routine execution context modes (runs_in_mode).
const (
	RunsInRoom         = "room"
	RunsInNewThread    = "new_thread"
	RunsInFreshSession = "fresh_session"
)

// Supported Routine result delivery modes (results_to_mode).
const (
	ResultsToRoom            = "room"
	ResultsToThread          = "thread"
	ResultsToNone            = "none"
	ResultsToExternalChannel = "external_channel"
	ResultsToLinearIssue     = "linear_issue"
)

// Supported Routine Run external delivery statuses.
const (
	ExternalDeliveryPending          = "pending"
	ExternalDeliveryDispatching      = "dispatching"
	ExternalDeliveryDelivered        = "delivered"
	ExternalDeliveryFailed           = "failed"
	ExternalDeliveryBlockedAirgap    = "blocked_airgap"
	ExternalDeliveryBlockedForbidden = "blocked_forbidden"
)

// Supported Routine execution history trigger kinds.
const (
	RunTriggerScheduled     = "scheduled"
	RunTriggerManual        = "manual"
	RunTriggerOnceWait      = "once_wait"
	RunTriggerWatchPR       = "watch_pr"
	RunTriggerWebhook       = "webhook"
	RunTriggerAppListener   = "app_listener"
	RunTriggerEventListener = "event_listener"
)

// Supported Routine execution history statuses.
const (
	RunStatusRunning             = "running"
	RunStatusSucceeded           = "succeeded"
	RunStatusFailed              = "failed"
	RunStatusSkippedPrecheck     = "skipped_precheck"
	RunStatusSkippedOverlap      = "skipped_overlap"
	RunStatusSkippedInactive     = "skipped_inactive"
	RunStatusSkippedMissedGrace  = "skipped_missed_grace"
	RunStatusSkippedClosed       = "skipped_closed"
	RunStatusSkippedQuiet        = "skipped_quiet"
	RunStatusFailedMissingSource = "failed_missing_source"
	RunStatusCanceled            = "canceled"
)

// RunCancelRequest identifies a live Agent Local Run associated with a running
// Routine execution to interrupt.
type RunCancelRequest struct {
	RunID      string
	ContextKey string
	AgentID    string
	RoomID     string
}

// RunCanceler requests live cancellation of an active Agent Local Run.
// Returned status values follow Agent Service cancel-run semantics
// ("canceled", "cancel_requested", "already_terminal", "not_found").
type RunCanceler func(ctx context.Context, req RunCancelRequest) (string, error)

// RoutineRun records one scheduled, manual, event, webhook, or app-listener
// execution attempt of a Routine.
type RoutineRun struct {
	ID                      string     `json:"id"`
	TenantID                string     `json:"tenant_id,omitempty"`
	RoomID                  string     `json:"room_id"`
	RoutineID               string     `json:"routine_id"`
	TriggerKind             string     `json:"trigger_kind"`
	Status                  string     `json:"status"`
	StartedAt               time.Time  `json:"started_at"`
	FinishedAt              *time.Time `json:"finished_at,omitempty"`
	CancellationRequestedAt *time.Time `json:"cancellation_requested_at,omitempty"`
	Summary                 string     `json:"summary,omitempty"`
	ErrorMessage            string     `json:"error_message,omitempty"`
	TriggerPayloadSummary   string     `json:"trigger_payload_summary,omitempty"`
	RunSessionID            *string    `json:"run_session_id,omitempty"`
	MessageID               *string    `json:"message_id,omitempty"`
	FoldedEventCount        int        `json:"folded_event_count,omitempty"`
	FoldKey                 string     `json:"-"`
	ExternalDeliveryStatus  *string    `json:"external_delivery_status,omitempty"`
	ExternalDeliveryDetail  string     `json:"external_delivery_detail,omitempty"`
	CreatedAt               time.Time  `json:"created_at"`
	UpdatedAt               time.Time  `json:"updated_at"`
}

// RoutineRunPage is one cursor-paginated slice of RoutineRun records.
type RoutineRunPage struct {
	Items      []RoutineRun
	HasMore    bool
	NextCursor string
}

// CancelRunResult reports the outcome of canceling a running Routine execution.
type CancelRunResult struct {
	Run    RoutineRun
	Status int
	Replay bool
}

// Reminder is a Routine: it runs on Cadence, or, as an app listener, it has
// Listener instead.
type Reminder struct {
	ID                            string                   `json:"id"`
	TenantID                      string                   `json:"-"`
	RoomID                        string                   `json:"room_id"`
	CreatedByActorID              string                   `json:"created_by_actor_id"`
	EventOwnerActorID             string                   `json:"event_owner_actor_id,omitempty"`
	Name                          string                   `json:"name"`
	Instruction                   string                   `json:"instruction"`
	MentionActorID                *string                  `json:"mention_actor_id,omitempty"`
	Cadence                       Cadence                  `json:"cadence"`
	Listener                      *Listener                `json:"listener,omitempty"`
	ModelOverride                 *string                  `json:"model_override,omitempty"`
	ReasoningEffortOverride       *string                  `json:"reasoning_effort_override,omitempty"`
	PrecheckCommand               *string                  `json:"precheck_command,omitempty"`
	WorkItemID                    *string                  `json:"work_item_id,omitempty"`
	MissedRunGraceMinutes         *int                     `json:"missed_run_grace_minutes,omitempty"`
	RunsInMode                    string                   `json:"runs_in_mode"`
	ResultsToMode                 string                   `json:"results_to_mode"`
	ResultsToTarget               *string                  `json:"results_to_target,omitempty"`
	ResultsToOwnerActorID         string                   `json:"-"`
	ResultsToBindingSnapshot      []byte                   `json:"-"`
	QuietWhenUnchanged            bool                     `json:"quiet_when_unchanged"`
	FailLoudOnMissingSource       bool                     `json:"fail_loud_on_missing_source"`
	LastQuietRunAt                *time.Time               `json:"last_quiet_run_at,omitempty"`
	EventUpgradeDismissedAt       *time.Time               `json:"event_upgrade_dismissed_at,omitempty"`
	EventUpgradeRollbackAvailable bool                     `json:"event_upgrade_rollback_available,omitempty"`
	EventUpgradePreviousCadence   *Cadence                 `json:"event_upgrade_previous_cadence,omitempty"`
	EventUpgradeSuggestion        *eventupgrade.Suggestion `json:"event_upgrade_suggestion,omitempty"`
	LastFireStatus                *string                  `json:"last_fire_status,omitempty"`
	LastFireAt                    *time.Time               `json:"last_fire_at,omitempty"`
	LastFireDetail                string                   `json:"last_fire_detail,omitempty"`
	Enabled                       bool                     `json:"enabled"`
	NextRunAt                     *time.Time               `json:"next_run_at,omitempty"`
	TrackingItemID                *string                  `json:"tracking_item_id,omitempty"`
	WatchPR                       *WatchPRState            `json:"watch_pr,omitempty"`
	Revision                      int64                    `json:"revision"`
	CreatedAt                     time.Time                `json:"created_at"`
	UpdatedAt                     time.Time                `json:"updated_at"`
}

// Listener names the connected app an app listener Routine listens to.
type Listener struct {
	// App is the connection provider: gmail, outlook, google_calendar, outlook_calendar, slack.
	App string `json:"app"`
}

type CreateInput struct {
	Name                    string
	Instruction             string
	MentionActorID          *string
	Cadence                 Cadence
	ModelOverride           *string
	ReasoningEffortOverride *string
	PrecheckCommand         *string
	WorkItemID              *string
	MissedRunGraceMinutes   *int
	RunsInMode              *string
	ResultsToMode           *string
	ResultsToTarget         *string
	QuietWhenUnchanged      *bool
	FailLoudOnMissingSource *bool
	Enabled                 *bool
	// TrackingItemID ties an Agent Routine to a Tracking Item of the Human it
	// represents; Purpose says what the Routine does for that item.
	TrackingItemID  string
	TrackingPurpose string
}

type UpdateInput struct {
	// ExpectedRevision 0 takes the current revision.
	ExpectedRevision        int64
	Name                    *string
	Instruction             *string
	MentionActorID          **string
	Cadence                 *Cadence
	ModelOverride           **string
	ReasoningEffortOverride **string
	PrecheckCommand         **string
	WorkItemID              **string
	MissedRunGraceMinutes   **int
	RunsInMode              *string
	ResultsToMode           *string
	ResultsToTarget         **string
	QuietWhenUnchanged      *bool
	FailLoudOnMissingSource *bool
	Enabled                 *bool
}

type Page struct {
	Items      []Reminder
	HasMore    bool
	NextCursor string
}

// TenantListFilter constrains a Tenant-scoped Human Routine listing.
type TenantListFilter struct {
	RoomID  *string
	Enabled *bool
	Cursor  string
	Limit   int32
}

// Result is a Routine write.
type Result struct {
	Value            Reminder
	Status           int
	Replay           bool
	settledTenantID  string
	settledRoutineID string
	settledRunStatus string
}

type ScheduleResult struct {
	ReminderID     string
	MessageID      string
	ScheduledFor   time.Time
	NextRunAt      time.Time
	RoomID         string
	RoomSeq        int64
	MentionDropped bool
	ModelOverride  string
	FireStatus     string
}
