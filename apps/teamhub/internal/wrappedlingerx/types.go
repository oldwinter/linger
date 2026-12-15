package wrappedlingerx

import (
	"context"
	"errors"
	"time"
)

// Supported Wrapped aggregation periods and validated query bounds.
const (
	PeriodYear = "year"
	Period30d  = "30d"

	MinYear            = 2024
	MinTZOffsetMinutes = -840
	MaxTZOffsetMinutes = 840
	MaxTimeZoneNameLen = 64
)

var (
	// ErrInvalidInput indicates malformed query parameters (period, year, or tz).
	ErrInvalidInput = errors.New("invalid wrapped query parameters")
)

// QueryInput holds validated caller parameters for a Wrapped aggregation.
type QueryInput struct {
	TenantID        string
	AccountID       string
	HumanActorID    string
	Period          string
	Year            int    // 0 means default to current local year
	TimeZone        string // Optional IANA timezone (e.g. America/Los_Angeles, Asia/Shanghai, UTC)
	TZOffsetMinutes int    // Legacy ECMAScript getTimezoneOffset() fallback (UTC - local, e.g. -480 for UTC+8)
	HasExplicitYear bool   // true when caller supplied ?year=
}

// WindowBounds specifies the half-open UTC interval [StartUTC, EndUTC) and
// local calendar bounds corresponding to a query window.
type WindowBounds struct {
	Period          string
	Year            int
	HumanActorID    string
	TimeZone        string         // Validated IANA timezone name when supplied; empty for fixed offset fallback
	TZOffsetMinutes int            // Clamped legacy offset (used only when TimeZone == "")
	Location        *time.Location // Resolved timezone location (IANA or FixedZone)
	StartUTC        time.Time
	EndUTC          time.Time
	StartLocalDate  time.Time // midnight local date represented as UTC date (YYYY-MM-DD 00:00:00Z)
	EndLocalDate    time.Time // inclusive last local date represented as UTC date
}

// MessageFact is a metadata-only message record (never contains message body).
// Primarily used by unit tests; postgresReader populates SQL-aggregated facts.
type MessageFact struct {
	RoomID        string
	RoomTitle     string
	AuthorActorID string
	AuthorKind    string // "human" | "agent"
	AuthorName    string
	AuthorAvatar  string
	AgentType     string // "anotherme" | "general" | ""
	MessageKind   string // "conversation" (empty treated as conversation in unit tests)
	IsDirectRoom  bool
	FiredRoutine  bool
	CreatedAt     time.Time
}

// AgentRunFact is a metadata-only execution record from agent_local_runs.
type AgentRunFact struct {
	AgentActorID string
	AgentName    string
	AgentAvatar  string
	AgentType    string // "anotherme" | "general"
	ContextKind  string // "meta" | "alter_ego" | "document" | ...
	Status       string
	CreatedAt    time.Time
}

// AutomationRunFact records a single automation run fact.
type AutomationRunFact struct {
	RoutineID   string
	RoutineName string
	Status      string // "succeeded" | "failed" | "canceled" | "running" | "skipped_*" | "legacy_triggered"
	StartedAt   time.Time
}

// ActivityBucketFact holds SQL-aggregated counts for a single (local_date, local_hour) bucket.
type ActivityBucketFact struct {
	LocalDate           string // YYYY-MM-DD in caller's local timezone
	LocalHour           int    // 0..23 in caller's local timezone
	TotalMessages       int
	UserMessages        int
	AgentMessages       int
	AgentRuns           int
	AutomationsExecuted int
	AutonomyEvents      int // agent messages + agent runs + executed automations
}

// AgentActivityFact holds SQL-aggregated direct/delegated counts for one agent.
type AgentActivityFact struct {
	AgentActorID   string
	AgentName      string
	AgentAvatar    string
	AgentType      string
	DirectCount    int
	DelegatedCount int
}

// RoomActivityFact holds SQL-aggregated conversation message totals for one accessible room.
type RoomActivityFact struct {
	RoomID       string
	RoomTitle    string
	MessageCount int
}

// RoomAgentActivityFact holds SQL-aggregated agent message counts within an accessible room.
type RoomAgentActivityFact struct {
	RoomID       string
	AgentActorID string
	AgentName    string
	Count        int
}

// AutomationSummaryFact holds SQL-aggregated counts per (routine_id, routine_name, status).
type AutomationSummaryFact struct {
	RoutineID   string
	RoutineName string
	Status      string
	Count       int
}

// ModelUsageFact summarizes runs and tokens for a (provider, model) pair.
type ModelUsageFact struct {
	Provider    string
	Model       string
	RunCount    int
	LocalTokens int64
	CloudTokens int64
	TotalTokens int64
}

// KnowledgeGrowthFacts captures new period-scoped knowledge records in the window.
type KnowledgeGrowthFacts struct {
	MemoriesAdded     int
	RulesAdded        int
	DocsCreated       int
	LivePanelsCreated int
	WorkItemsCreated  int
	VoiceSessions     int
}

// ChannelFact represents an active communication channel for the user.
type ChannelFact struct {
	ID     string
	Label  string
	Active bool
}

// RawSnapshot contains all read-only metadata fetched for a single tenant window.
// Callers may populate either the SQL-aggregated slices (used by postgresReader)
// or the raw per-event slices (used by unit tests).
type RawSnapshot struct {
	InstalledAt        *time.Time
	AvailableYears     []int
	Messages           []MessageFact
	AgentRuns          []AgentRunFact
	AutomationRuns     []AutomationRunFact
	ActivityBuckets    []ActivityBucketFact
	AgentCounts        []AgentActivityFact
	RoomSummaries      []RoomActivityFact
	RoomAgentCounts    []RoomAgentActivityFact
	AutomationStats    []AutomationSummaryFact
	ModelUsage         []ModelUsageFact
	Knowledge          KnowledgeGrowthFacts
	EnabledSkillsCount int // Current point-in-time workspace config; excluded from historical period totals
	Channels           []ChannelFact
}

// Reader loads tenant-scoped raw facts from persistent storage.
type Reader interface {
	ReadSnapshot(ctx context.Context, input QueryInput, bounds WindowBounds) (RawSnapshot, error)
}

// Coverage reports honestly which data dimensions have real activity.
type Coverage struct {
	HasMessages        bool
	HasAgentRuns       bool
	HasAutomations     bool
	HasModelUsage      bool
	HasKnowledgeGrowth bool
	HasChannels        bool
}

// Meta holds top-level metadata and coverage flags.
type Meta struct {
	Period            string
	Year              int
	AvailableYears    []int
	GeneratedAt       time.Time
	InstalledAt       *time.Time
	DaysSinceInstall  int
	ActiveDays        int
	LongestStreakDays int
	IsSparse          bool
	TotalEvents       int
	Coverage          Coverage
}

// TopAction summarizes a leading user/agent workflow category.
type TopAction struct {
	ID       string
	Label    string
	Category string
	Count    int
}

// Rhythm holds Act 1 temporal cadence and night-watch metrics.
type Rhythm struct {
	TotalMessages           int
	TotalUserMessages       int
	TotalAgentRuns          int
	HourlyActivity          []int
	PeakHour                int
	PeakWeekday             int
	AfterHoursAutonomyCount int
	AfterHoursAutonomyRatio float64
	TopActions              []TopAction
}

// DirectVsDelegated splits direct Another Me work from delegated specialist work.
type DirectVsDelegated struct {
	Direct    int
	Delegated int
}

// TopAgent identifies an active agent in the period.
type TopAgent struct {
	ID     string
	Name   string
	Avatar string
	Role   string
	Count  int
}

// AgentPair identifies two agents frequently collaborating in shared rooms.
type AgentPair struct {
	AgentA string
	AgentB string
	Count  int
}

// HighlightRoom identifies the most active accessible room in the period.
type HighlightRoom struct {
	ID           string
	Title        string
	MessageCount int
	AgentNames   []string
}

// ScoreAxes are the 4 normalized [0, 1] personality fingerprint axes.
type ScoreAxes struct {
	NightOwl        float64
	LocalPurity     float64
	CrewBreadth     float64
	AutonomyDensity float64
}

// Archetype captures the deterministic user workflow persona.
type Archetype struct {
	ID        string
	ScoreAxes ScoreAxes
}

// Crew holds Act 2 agent collaboration and highlight room metrics.
type Crew struct {
	ActiveAgentsCount   int
	TotalCollaborations int
	DirectVsDelegated   DirectVsDelegated
	TopAgents           []TopAgent
	TopPair             *AgentPair
	TimelineLabels      []string
	TimelineCounts      []int
	PeakTimelineIndex   int
	HighlightRoom       *HighlightRoom
	Archetype           Archetype
}

// TopModel summarizes one model's usage and locality.
type TopModel struct {
	Name     string
	Provider string
	IsLocal  bool
	Count    int
	Tokens   int64
}

// TopAutomation summarizes one frequently executed automation.
type TopAutomation struct {
	ID    string
	Name  string
	Count int
}

// KnowledgeGrowth holds Act 3 historical period knowledge vault expansion metrics.
type KnowledgeGrowth struct {
	MemoriesAdded     int
	RulesAdded        int
	DocsCreated       int
	LivePanelsCreated int
}

// LocalAutonomy holds Act 3 local-first purity, automations, knowledge, and channels.
type LocalAutonomy struct {
	LocalRuns             int
	CloudRuns             int
	LocalRatio            float64
	TopModels             []TopModel
	AutomationsExecuted   int
	AutomationsSucceeded  int
	AutomationSuccessRate *float64 // nil when no executed runs have recorded terminal outcomes
	TopAutomations        []TopAutomation
	KnowledgeGrowth       KnowledgeGrowth
	EnabledSkillsCount    int // Point-in-time enabled skills config; excluded from historical period totals
	ChannelsUsed          []ChannelFact
}

// Fingerprint holds Act 4 deterministic generative wallpaper seed parameters.
type Fingerprint struct {
	NightOwl           float64
	LocalPurity        float64
	CrewBreadth        float64
	AutonomyDensity    float64
	Seed               float64
	RecommendedPalette string
}

// Summary is the complete domain response returned by Service.GetSummary.
type Summary struct {
	Meta          Meta
	Rhythm        Rhythm
	Crew          Crew
	LocalAutonomy LocalAutonomy
	Fingerprint   Fingerprint
}
