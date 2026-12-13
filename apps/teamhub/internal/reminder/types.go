package reminder

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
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
	// ErrWaitEventInvalid is a malformed once_wait event specification.
	ErrWaitEventInvalid = fmt.Errorf("%w: once_wait", ErrInvalid)
	// ErrWatchPRInvalid is a malformed composite watch-pr specification.
	ErrWatchPRInvalid = fmt.Errorf("%w: watch_pr", ErrInvalid)
	// ErrModelOverrideInvalid is an invalid model_override identifier.
	ErrModelOverrideInvalid = fmt.Errorf("%w: model_override", ErrInvalid)
	// ErrPrecheckInvalid is an invalid precheck_command specification.
	ErrPrecheckInvalid = fmt.Errorf("%w: precheck_command", ErrInvalid)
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
	// WaitEventSource, WaitEventKey, and WaitEventKinds configure a "once_wait"
	// Routine that fires on the first matching event or at RunAt, whichever comes
	// first.
	WaitEventSource string
	WaitEventKey    string
	WaitEventKinds  []string
}

type Authority struct {
	TenantID  string
	RoomID    string
	ActorID   string
	Archived  bool
	Principal *agentcredential.Principal
}

// Cadence is the persisted Routine schedule shape.
type Cadence struct {
	Kind            string     `json:"kind"`
	Timezone        string     `json:"timezone"`
	Hour            *int       `json:"hour,omitempty"`
	Minute          *int       `json:"minute,omitempty"`
	Weekdays        []string   `json:"weekdays,omitempty"`
	IntervalMinutes *int       `json:"interval_minutes,omitempty"`
	RunAt           *time.Time `json:"run_at,omitempty"`
	CronExpression  string     `json:"cron_expression,omitempty"`
	WaitEventSource string     `json:"wait_event_source,omitempty"`
	WaitEventKey    string     `json:"wait_event_key,omitempty"`
	WaitEventKinds  []string   `json:"wait_event_kinds,omitempty"`
}

// PrecheckResult reports the outcome of running a Routine's precheck command.
type PrecheckResult struct {
	Passed   bool
	ExitCode int
	Detail   string
	Output   string
}

// PrecheckRunner runs a Routine's optional precheck command before waking an
// Agent. Returning Passed=false records skipped_precheck without waking any
// Agent.
type PrecheckRunner func(ctx context.Context, routine Reminder) (PrecheckResult, error)

// Reminder is a Routine: it runs on Cadence, or, as an app listener, it has
// Listener instead.
type Reminder struct {
	ID               string        `json:"id"`
	TenantID         string        `json:"-"`
	RoomID           string        `json:"room_id"`
	CreatedByActorID string        `json:"created_by_actor_id"`
	Name             string        `json:"name"`
	Instruction      string        `json:"instruction"`
	MentionActorID   *string       `json:"mention_actor_id,omitempty"`
	Cadence          Cadence       `json:"cadence"`
	Listener         *Listener     `json:"listener,omitempty"`
	ModelOverride    *string       `json:"model_override,omitempty"`
	PrecheckCommand  *string       `json:"precheck_command,omitempty"`
	LastFireStatus   *string       `json:"last_fire_status,omitempty"`
	LastFireAt       *time.Time    `json:"last_fire_at,omitempty"`
	LastFireDetail   string        `json:"last_fire_detail,omitempty"`
	Enabled          bool          `json:"enabled"`
	NextRunAt        *time.Time    `json:"next_run_at,omitempty"`
	TrackingItemID   *string       `json:"tracking_item_id,omitempty"`
	WatchPR          *WatchPRState `json:"watch_pr,omitempty"`
	Revision         int64         `json:"revision"`
	CreatedAt        time.Time     `json:"created_at"`
	UpdatedAt        time.Time     `json:"updated_at"`
}

// Listener names the connected app an app listener Routine listens to.
type Listener struct {
	// App is the connection provider: gmail, outlook, google_calendar, outlook_calendar, slack.
	App string `json:"app"`
}

type CreateInput struct {
	Name            string
	Instruction     string
	MentionActorID  *string
	Cadence         Cadence
	ModelOverride   *string
	PrecheckCommand *string
	Enabled         *bool
	// TrackingItemID ties an Agent Routine to a Tracking Item of the Human it
	// represents; Purpose says what the Routine does for that item.
	TrackingItemID  string
	TrackingPurpose string
}

type UpdateInput struct {
	// ExpectedRevision 0 takes the current revision.
	ExpectedRevision int64
	Name             *string
	Instruction      *string
	MentionActorID   **string
	Cadence          *Cadence
	ModelOverride    **string
	PrecheckCommand  **string
	Enabled          *bool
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
	Value  Reminder
	Status int
	Replay bool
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
