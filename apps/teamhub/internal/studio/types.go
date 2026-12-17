// Package studio provides read-only Live Studio snapshot projections and
// zero-LLM overnight timelapse replay projections for TeamHub tenants.
package studio

import (
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/teammd"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
)

const (
	// DoneTTL controls how long a recently completed run or WorkItem remains in
	// the "done" state before decaying cleanly to "idle".
	DoneTTL = 15 * time.Second

	// LookAroundRecentTTL controls how long a freshly completed Look Around
	// sweep remains surfaced as "look_around".
	LookAroundRecentTTL = 60 * time.Second

	// CompactingTTL controls how long recent context compaction remains flagged
	// on an agent entry.
	CompactingTTL = 15 * time.Second

	// RecentHandoffWindow bounds cross-agent WorkItem handoff edges included in
	// the live studio snapshot.
	RecentHandoffWindow = 10 * time.Minute

	// MaxHandoffEdges caps the total number of handoff edges returned in a
	// snapshot so the canvas topology stays readable.
	MaxHandoffEdges = 12

	// DefaultTimelapseWindow is the default lookback period when "from" is
	// omitted on the timelapse endpoint.
	DefaultTimelapseWindow = 12 * time.Hour

	// MaxTimelapseWindow caps the maximum queryable timelapse window.
	MaxTimelapseWindow = 72 * time.Hour

	// MaxTimelapseEvents bounds the number of replay events returned for smooth
	// 8-10 second 20x timelapse playback.
	MaxTimelapseEvents = 120

	// ErrorSignalRecencyWindow bounds how far back failed runs are inspected
	// when computing live error streaks.
	ErrorSignalRecencyWindow = 24 * time.Hour

	maxDisplayNameRunes   = 120
	maxRoleRunes          = 120
	maxAvatarKeyBytes     = 128
	maxActivityLabelRunes = 240
	maxEdgeLabelRunes     = 240
	maxEventIDBytes       = 128
)

// AgentProfile holds the directory metadata for one visible Agent.
type AgentProfile struct {
	ActorID            string
	AgentManagementID  string
	DisplayName        string
	AvatarKey          string
	Role               string
	Description        string
	AgentType          string
	ComputerID         string
	LocalRuntimeType   string
	RuntimeModel       string
	RuntimeDiagnostics []byte
	LocalModelSnapshot []byte
	ContextWindow      int64
	UpdatedAt          time.Time
}

// NeedsYouSignal represents an unsnoozed pending approval, waiting-on-human
// WorkItem, or blocked terminal tied to an Agent in the caller's inbox.
type NeedsYouSignal struct {
	AgentActorID  string
	DecisionID    string
	RoomID        string
	WorkItemID    string
	ActivityLabel string
	OccurredAt    time.Time
}

// RunSignal captures a recent or active local execution run for one Agent.
type RunSignal struct {
	RunID                    string
	AgentActorID             string
	RoomID                   string
	WorkItemID               string
	Status                   string // queued, running, succeeded, failed, canceled
	Replied                  bool
	VisibilityTitle          string
	ErrorMessage             string
	QuotaRateLimited         bool
	CompactionCount          int64
	TotalTokens              int64
	LastContextUsedTokens    int64
	UsageRaw                 []byte
	UsageUpdatedRaw          []byte
	UsageUpdatedLookupFailed bool
	StartedAt                *time.Time
	FinishedAt               *time.Time
	CreatedAt                time.Time
	UpdatedAt                time.Time
}

// CompactionSignal records an execution context compaction signal for an Agent.
type CompactionSignal struct {
	AgentActorID  string
	NoticePending bool
	OccurredAt    time.Time
}

// QuotaWaitSignal records an explicit quota cooldown or waiting-on-quota state
// for an Agent.
type QuotaWaitSignal struct {
	AgentActorID string
	RoomID       string
	WorkItemID   string
	ResetAt      *time.Time
	Reason       string
	OccurredAt   time.Time
}

// LookAroundSignal captures the current Look Around sweep state for an Agent.
type LookAroundSignal struct {
	AgentActorID        string
	LastStatus          string // idle, queued, running, succeeded, skipped_unchanged, skipped_asleep, failed, auto_disabled
	LastRunAt           *time.Time
	ConsecutiveFailures int
	UpdatedAt           time.Time
}

// WorkItemSignal captures WorkItem state relevant to Live Studio and Timelapse
// projections.
type WorkItemSignal struct {
	ID                      string
	Number                  int64
	Title                   string
	State                   string // open, in_progress, waiting, resolved
	Resolution              string
	WaitReason              string
	WakeSource              string
	OriginRoomID            string
	WorkRoomID              string
	AssigneeActorIDs        []string
	UpdatedByActorID        string
	TaskExecutionStatus     string
	TaskExecutionReasonCode string
	TaskExecutionUpdatedAt  *time.Time
	ExternalLinks           []workitem.ExternalLink
	CreatedAt               time.Time
	UpdatedAt               time.Time
}

// TeamProtocolRoom carries a visible Room's parsed team.md protocol document.
type TeamProtocolRoom struct {
	RoomID    string
	Document  teammd.Document
	UpdatedAt *time.Time
}

// HandoffSignal records a recent cross-agent WorkItem assignment/handoff.
type HandoffSignal struct {
	FromActorID string
	ToActorID   string
	RoomID      string
	Label       string
	OccurredAt  time.Time
}

// SnapshotInput holds all preloaded, already-authorized tenant data needed to
// build a deterministic LiveStudioSnapshotResponse without performing I/O.
type SnapshotInput struct {
	Now            time.Time
	Agents         []AgentProfile
	NeedsYou       []NeedsYouSignal
	Runs           []RunSignal
	Compactions    []CompactionSignal
	QuotaWaits     []QuotaWaitSignal
	LookAround     []LookAroundSignal
	WorkItems      []WorkItemSignal
	TeamProtocols  []TeamProtocolRoom
	RecentHandoffs []HandoffSignal
}

// WorkItemActivitySignal captures one WorkItem timeline transition or handoff
// activity within a timelapse window.
type WorkItemActivitySignal struct {
	ID            string
	WorkItemID    string
	WorkItemTitle string
	Kind          string
	ActorID       string
	TargetActorID string
	FromState     string
	ToState       string
	RoomID        string
	WaitReason    string
	WakeSource    string
	OccurredAt    time.Time
}

// JournalEntrySignal captures one deterministic completion journal row from
// agent_memory_journal_entries.
type JournalEntrySignal struct {
	ID           string
	AgentActorID string
	WorkItemID   string
	EntryLine    string
	OccurredAt   time.Time
}

// LookAroundEventSignal captures one Look Around sweep or suggestion generated
// within a timelapse window.
type LookAroundEventSignal struct {
	ID           string
	AgentActorID string
	Title        string
	OccurredAt   time.Time
}

// TimeInterval represents a half-open [Start, End] activity window used for
// computing merged non-overlapping active duration.
type TimeInterval struct {
	Start time.Time
	End   time.Time
}

// TimelapseInput holds all preloaded, already-authorized tenant records needed
// to build a zero-LLM LiveStudioTimelapseResponse without performing I/O.
type TimelapseInput struct {
	WindowStart      time.Time
	WindowEnd        time.Time
	Now              time.Time
	Redact           bool
	Agents           []AgentProfile
	WorkItems        []WorkItemSignal
	Activities       []WorkItemActivitySignal
	JournalEntries   []JournalEntrySignal
	Runs             []RunSignal
	LookAroundEvents []LookAroundEventSignal
	// LocalSavingsUSD holds verified positive local-inference savings in USD for
	// the window. Values <= 0 are omitted from the response.
	LocalSavingsUSD float64
}
