// Package lifealchemy implements the "#05" Life Waste Alchemy light edition:
// monthly perforated receipt ticket stubs, a single quiet cross-time slow
// flashback card, and silent 14-day undercurrent observations.
//
// All records are strictly scoped to one Human Actor inside one Tenant and draw
// solely from human-facing sources (Daily/Weekly reports, Pocket Notes,
// accessible finalized meetings, and the owner's Work/Tracking items — strictly
// excluding agent_memory_journal_entries). Raw secrets and filesystem paths are
// permanently stripped before persistence and are never restored even when
// redact=false is requested.
package lifealchemy

import (
	"context"
	"errors"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/memoryclient"
)

const (
	// MaxTicketsPerOwner caps retained monthly stubs per Human Actor.
	MaxTicketsPerOwner = 36
	// DefaultOverviewMonths matches the frozen contract default (recent 6 months).
	DefaultOverviewMonths = 6
	// MaxOverviewMonths bounds GET /life-alchemy/overview ?months=.
	MaxOverviewMonths = 12
	// MaxLookbackMonths limits how far in the past a caller may generate stubs.
	MaxLookbackMonths = 36
	// UndercurrentRequiredDays enforces the quiet 14-day accumulation gate:
	// no undercurrent card surfaces before 14 distinct active days accumulate.
	UndercurrentRequiredDays = 14
	// UndercurrentTrialDays is the gentle observation window when trying a card.
	UndercurrentTrialDays = 14
	// UndercurrentLookbackDays is the trailing window inspected for activity.
	UndercurrentLookbackDays = 90
	// MinFlashbackAgeDays keeps slow flashbacks genuinely cross-time.
	MinFlashbackAgeDays = 14
	// MaxHighlightsPerTicket bounds highlight lines stored per monthly stub.
	MaxHighlightsPerTicket = 8
	// MaxSourceRefsPerTicket bounds opaque source references stored per stub.
	MaxSourceRefsPerTicket = 24
	// MaxFlippedNoteRunes bounds the personal reflection note on a stub's back.
	MaxFlippedNoteRunes = 280
	// MaxFeedbackNoteRunes bounds an optional feedback note on an undercurrent action.
	MaxFeedbackNoteRunes = 280
	// MaxHighlightRunes bounds a single highlight line.
	MaxHighlightRunes = 200
	// MaxFlashbackExcerptRunes bounds a slow flashback excerpt.
	MaxFlashbackExcerptRunes = 280
	// MaxPocketNoteRunes mirrors the pocket_notes body check constraint.
	MaxPocketNoteRunes = 20000
	// MaxSourceRowsPerKind caps each SQL aggregation query for bounded latency.
	MaxSourceRowsPerKind = 200
)

// Supported woodcut postmark stamp identifiers for monthly receipt stubs.
const (
	StampPaper   = "paper"
	StampCompass = "compass"
	StampLantern = "lantern"
	StampSprout  = "sprout"
	StampArchive = "archive"
	StampSpark   = "spark"
)

// Human-facing source kind identifiers persisted in ticket highlights and flashbacks.
const (
	SourceDailyReport  = "daily_report"
	SourceWeeklyReport = "weekly_report"
	SourcePocketNote   = "pocket_note"
	SourceMeeting      = "meeting"
	SourceWorkItem     = "work_item"
	SourceTrackingItem = "tracking_item"
)

// Cross-time slow flashback distance bucket identifiers.
const (
	DistanceOneYear     = "one_year"
	DistanceSixMonths   = "six_months"
	DistanceThreeMonths = "three_months"
	DistanceOneMonth    = "one_month"
	DistanceTwoWeeks    = "two_weeks"
	DistanceEarlier     = "earlier"
)

// Supported user actions recorded on a slow flashback card.
const (
	FlashbackActionSkip     = "skip"
	FlashbackActionSaveNote = "save_note"
)

// Lifecycle status values for quiet 14-day undercurrent observations.
const (
	StatusCollecting = "collecting"
	StatusSurfaced   = "surfaced"
	StatusTrying     = "trying"
	StatusDismissed  = "dismissed"
	StatusMuted      = "muted"
)

// Supported user actions on an undercurrent observation card.
const (
	UndercurrentActionTry     = "try"
	UndercurrentActionDismiss = "dismiss"
	UndercurrentActionMute    = "mute"
	UndercurrentActionUnmute  = "unmute"
)

var (
	// ErrInvalidInput reports malformed month keys, dates, stamps, or lengths.
	ErrInvalidInput = errors.New("invalid life alchemy input")
	// ErrSensitiveInput reports user-supplied notes containing detected secrets.
	ErrSensitiveInput = errors.New("input contains potential secrets")
	// ErrNotFound reports a missing record or one belonging to another owner.
	ErrNotFound = errors.New("life alchemy record was not found")
	// ErrUndercurrentLocked reports trying to start an observation before its
	// 14-day evidence window has been accumulated.
	ErrUndercurrentLocked = errors.New("undercurrent observation requires at least 14 evidence days")
)

// MemoryReader optionally supplies Daily and Weekly period reports from the
// personal Memory service. A nil or unreachable reader degrades cleanly to
// Postgres-backed Pocket Notes, meetings, work items, and tracking items.
type MemoryReader interface {
	ListPersonalMemoryEntries(
		ctx context.Context,
		tenantID string,
		ownerActorID string,
		kind, cursor *string,
		limit *int,
	) (memoryclient.MemoryEntryPage, error)
}

// SourceRef is an opaque reference to a personal source entry (never a local path).
type SourceRef struct {
	SourceKind string `json:"source_kind"`
	SourceDate string `json:"source_date"`
	SourceRef  string `json:"source_ref"`
}

// Highlight is one permanently secret- and path-scrubbed highlight line stored
// in highlights_json or redacted_highlights_json.
type Highlight struct {
	ID         string `json:"id"`
	Text       string `json:"text"`
	SourceKind string `json:"source_kind"`
	SourceDate string `json:"source_date"`
	SourceRef  string `json:"source_ref,omitempty"`
}

// Stats holds deterministic monthly counts persisted in stats_json.
type Stats struct {
	ActiveDays    int `json:"active_days"`
	DailyReports  int `json:"daily_reports"`
	WeeklyReports int `json:"weekly_reports"`
	PocketNotes   int `json:"pocket_notes"`
	Meetings      int `json:"meetings"`
	TasksResolved int `json:"tasks_resolved"`
	TrackingDone  int `json:"tracking_done"`
}

// Ticket represents one monthly perforated receipt ticket stub.
type Ticket struct {
	ID             string
	TenantID       string
	OwnerActorID   string
	MonthKey       string
	SerialNo       string
	Title          string
	RedactedTitle  string
	Subtitle       string
	StampKind      string
	Stats          Stats
	Highlights     []Highlight
	SourceRefs     []SourceRef
	RedactionCount int
	FlippedNote    string
	IsSample       bool
	Redacted       bool
	GeneratedAt    time.Time
	UpdatedAt      time.Time
}

// SlowFlashback is today's single quiet cross-time flashback card.
type SlowFlashback struct {
	SourceRef      string
	SourceKind     string
	SourceDate     string
	DistanceKind   string
	DaysAgo        int
	Title          string
	Excerpt        string
	Redacted       bool
	RedactionCount int
}

// UndercurrentSignal stores deterministic statistics behind an observation.
type UndercurrentSignal struct {
	Metric       string   `json:"metric"`
	RequiredDays int      `json:"required_days"`
	EvidenceDays int      `json:"evidence_days"`
	Ratio        *float64 `json:"ratio,omitempty"`
	PeakLabel    string   `json:"peak_label,omitempty"`
}

// UndercurrentExperiment represents one silent 14-day statistical observation.
type UndercurrentExperiment struct {
	ID              string
	TenantID        string
	OwnerActorID    string
	PatternKey      string
	Title           string
	Hypothesis      string
	EvidenceSummary string
	EvidenceDays    int
	RequiredDays    int
	Status          string
	Signal          UndercurrentSignal
	StartedAt       *time.Time
	EndsAt          *time.Time
	FeedbackNote    string
	UpdatedAt       time.Time
}

// UndercurrentSummary is returned inside OverviewResult. When fewer than 14
// distinct active days have accumulated, Status is "collecting" and Experiment
// is nil. When Status is "muted", Experiment stays nil and MutedExperimentID
// exposes the minimal identifier needed for cross-device unmute restoration.
type UndercurrentSummary struct {
	Status            string
	EvidenceDays      int
	RequiredDays      int
	MutedExperimentID string
	Experiment        *UndercurrentExperiment
}

// OverviewInput parametrizes GetOverview.
type OverviewInput struct {
	Redact bool
	Months int
	Day    string
}

// OverviewResult is the unified response for GET /life-alchemy/overview.
type OverviewResult struct {
	ReferenceDay  string
	Redacted      bool
	SamplePreview bool
	MaxTickets    int
	Tickets       []Ticket
	SlowFlashback *SlowFlashback
	Undercurrent  UndercurrentSummary
}

// GenerateTicketInput selects the month to deterministically compile.
type GenerateTicketInput struct {
	MonthKey string
	Redact   bool
}

// UpdateTicketInput updates the back-of-stub reflection note and/or stamp.
type UpdateTicketInput struct {
	FlippedNote *string
	StampKind   *string
	Redact      bool
}

// FlashbackActionInput records skipping or saving a slow flashback line.
type FlashbackActionInput struct {
	SourceRef     string
	Action        string
	FlashbackDate string
	NoteExcerpt   string
}

// FlashbackActionResult confirms the recorded action.
type FlashbackActionResult struct {
	SourceRef     string
	Action        string
	FlashbackDate string
	SavedToPocket bool
}

// UndercurrentActionInput applies a zero-penalty try/dismiss/mute/unmute action.
type UndercurrentActionInput struct {
	Action       string
	FeedbackNote *string
}

func isValidStampKind(kind string) bool {
	switch kind {
	case StampPaper, StampCompass, StampLantern, StampSprout, StampArchive, StampSpark:
		return true
	default:
		return false
	}
}
