// Package personalpulse owns personal Ideas, Host-Verified Goals, and the
// Moments editorial edition backed by TeamHub Postgres, Proactive Rules,
// Pocket Notes, and Personal Memory.
package personalpulse

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/memoryclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
)

// Bounded retention and per-edition limits for Personal Pulse records.
const (
	MaxIdeasPerOwner             = 80
	MaxIdeasQueryLimit           = 240
	MaxGoalsPerOwner             = 40
	MaxCheckpointsPerGoal        = 24
	MaxLinkedWorkItems           = 32
	MaxTagsPerIdea               = 8
	MaxEvidencePerIdea           = 12
	MaxMomentsPerEdition         = 40
	MaxCuratedMomentsPerEdition  = 5
	MinDistilledIdeasPerEdition  = 3
	MaxDistilledIdeasPerEdition  = 6
	MaxDreamingRulesInFeed       = 6
	MaxGoalRecommendations       = 3
	DefaultSnoozeHours           = 8
	SuppressionCooldownDays      = 30
	ExposureFatigueQuietDays     = 7
	IncrementalSynthesisCooldown = 6 * time.Hour
	GeneratingInFlightWindow     = 3 * time.Minute
)

// Synthesis mode labels returned to callers for transparency.
const (
	SynthesisModeLLM           = "llm"
	SynthesisModeDeterministic = "deterministic"
)

// Generation source labels persisted on personal_pulse_editions rows.
const (
	GenerationSourceLLM      = "llm"
	GenerationSourceFallback = "fallback"
)

// Domain sentinel errors mapped cleanly to HTTP envelopes in internal/app.
var (
	ErrInvalidInput             = errors.New("invalid personal pulse input")
	ErrNotFound                 = errors.New("personal pulse record not found")
	ErrContractLocked           = errors.New("goal contract is host-locked; unlock before modifying acceptance criteria")
	ErrContractRevisionConflict = errors.New("goal contract revision is stale; reload and retry")
	ErrIdeaAlreadyPromoted      = errors.New("idea was already promoted to a goal")
	ErrLimitReached             = errors.New("personal pulse item limit reached")
	ErrWorkItemUnavailable      = errors.New("work item service is unavailable")
)

// ProactiveBridge reads and writes the owner's real Proactive Rules book and
// quiet Dreaming clues so Moments feedback closes the loop without polluting
// permanent human-authored rule slots.
type ProactiveBridge interface {
	Rules(ctx context.Context, owner proactive.Owner) (proactive.RuleBook, error)
	AddHumanRule(ctx context.Context, owner proactive.Owner, text string, changeNote string) (proactive.Rule, error)
	UpsertHumanRuleReplacing(ctx context.Context, owner proactive.Owner, replaceRuleID, text, changeNote string) (proactive.Rule, error)
	DeleteRuleIfExists(ctx context.Context, owner proactive.Owner, ruleID string) error
	RecordMomentClue(ctx context.Context, owner proactive.Owner, clue proactive.Clue, changeNote string) (proactive.Clue, error)
}

// WorkItemCreator creates human-authored Work Items inside an existing
// transaction so Goal task spawning stays atomic.
type WorkItemCreator interface {
	CreateForHumanTx(ctx context.Context, tx pgx.Tx, accountID, tenantID string, input workitem.CreateInput) (workitem.Item, error)
}

// MemoryReader optionally supplies personal Memory / Wiki summaries for idea
// distillation and editorial reflections.
type MemoryReader interface {
	ListPersonalMemoryEntries(
		ctx context.Context,
		tenantID string,
		ownerActorID string,
		kind, cursor *string,
		limit *int,
	) (memoryclient.MemoryEntryPage, error)
}

// WikiRelatedReader is an optional capability on MemoryReader that surfaces
// semantically or lexically related published Wiki pages for true cross-page
// Wiki collisions during Idea distillation.
type WikiRelatedReader interface {
	GetRelatedPersonalWikiPages(
		ctx context.Context,
		tenantID string,
		ownerActorID string,
		documentID *string,
		pageKey *string,
		excludePageKeys []string,
		limit *int,
	) (memoryclient.PersonalWikiRelatedResponse, error)
}

// WikiSearchReader is an optional capability on MemoryReader that executes
// hybrid RRF semantic + lexical Personal Wiki search.
type WikiSearchReader interface {
	SearchPersonalWiki(
		ctx context.Context,
		tenantID string,
		ownerActorID string,
		query string,
		collection *string,
		limit *int,
	) (memoryclient.PersonalWikiSearchResponse, error)
}

// ActionHomeMute represents one owner mute preference mirrored from Action Home
// so muted categories stay silent consistently across Action Home and Pulse.
type ActionHomeMute struct {
	RuleKey  string
	Source   string
	Category string
	Label    string
}

// ActionHomeMuteReader optionally reads the owner's Action Home mute rules.
type ActionHomeMuteReader interface {
	ListMutesForPulse(tenantID, ownerActorID string) ([]ActionHomeMute, error)
}

// SynthesisJobRequest describes one asynchronous Personal Pulse synthesis job.
type SynthesisJobRequest struct {
	TenantID     string
	OwnerActorID string
	EditionDay   string
	Locale       string
	Force        bool
	Reason       string
	HighPriority bool
}

// SynthesisEnqueuer optionally enqueues asynchronous River synthesis jobs.
type SynthesisEnqueuer interface {
	EnqueuePersonalPulseSynthesis(ctx context.Context, req SynthesisJobRequest) error
}

// EvidenceItem records one scrubbed local source citation backing an Idea.
type EvidenceItem struct {
	Label string `json:"label"`
	Kind  string `json:"kind"`
	Ref   string `json:"ref,omitempty"`
	Date  string `json:"date,omitempty"`
}

// Idea is a local-context spark awaiting fermentation, execution, or promotion.
type Idea struct {
	ID                 string
	TenantID           string
	OwnerActorID       string
	SourceKey          string
	OriginKind         string
	Status             string
	Title              string
	Summary            string
	WhyNow             string
	SuggestedFirstStep string
	Evidence           []EvidenceItem
	Tags               []string
	Confidence         int
	PromotedGoalID     string
	LastRunRoomID      string
	Locale             string
	SuggestionCategory string
	RunPrompt          string
	TopicSignature     string
	CreatedAt          time.Time
	UpdatedAt          time.Time
}

// IdeaCounts tracks how many Ideas sit in each lifecycle bucket.
type IdeaCounts struct {
	Fresh      int
	Incubating int
	Promoted   int
	Dismissed  int
}

// IdeaListResult bundles filtered Ideas with aggregate lifecycle counts.
type IdeaListResult struct {
	Items           []Idea
	Counts          IdeaCounts
	LastDistilledAt *time.Time
}

// DistillIdeasInput carries optional locale and refresh directives for distillation.
type DistillIdeasInput struct {
	Locale         string
	AcceptLanguage string
	ForceRefresh   bool
}

// DistillIdeasResult reports newly distilled sparks and scanned local sources.
type DistillIdeasResult struct {
	CreatedCount    int
	UpdatedCount    int
	Items           []Idea
	Counts          IdeaCounts
	ScannedSources  []string
	LastDistilledAt *time.Time
	Locale          string
	SynthesisMode   string
}

// CreateIdeaInput carries validated fields for capturing a manual spark.
type CreateIdeaInput struct {
	Title              string
	Summary            string
	WhyNow             string
	SuggestedFirstStep string
	OriginKind         string
	Tags               []string
	Evidence           []EvidenceItem
	SuggestionCategory string
	RunPrompt          string
}

// UpdateIdeaInput carries optional partial updates to an existing Idea.
type UpdateIdeaInput struct {
	Status             *string
	Title              *string
	Summary            *string
	WhyNow             *string
	SuggestedFirstStep *string
	Tags               *[]string
	LastRunRoomID      *string
	SuggestionCategory *string
	RunPrompt          *string
}

// LinkedWorkItemSummary carries live execution status for a Work Item linked
// to a Goal or one of its checkpoints.
type LinkedWorkItemSummary struct {
	ID              string    `json:"id"`
	Number          int64     `json:"number"`
	Kind            string    `json:"kind"`
	Title           string    `json:"title"`
	State           string    `json:"state"`
	Resolution      string    `json:"resolution,omitempty"`
	Priority        string    `json:"priority"`
	ExecutionStatus string    `json:"execution_status,omitempty"`
	UpdatedAt       time.Time `json:"updated_at"`
}

// GoalCheckpoint is one verifiable acceptance milestone inside a Goal contract.
type GoalCheckpoint struct {
	ID             string                 `json:"id"`
	Title          string                 `json:"title"`
	Kind           string                 `json:"kind"`
	Verified       bool                   `json:"verified"`
	VerifiedAt     *time.Time             `json:"verified_at,omitempty"`
	EvidenceNote   string                 `json:"evidence_note,omitempty"`
	EvidenceDigest string                 `json:"evidence_digest,omitempty"`
	WorkItemID     string                 `json:"work_item_id,omitempty"`
	ReadyToVerify  bool                   `json:"-"`
	LinkedWorkItem *LinkedWorkItemSummary `json:"-"`
}

// GoalCheckpointInput defines a checkpoint when creating or editing an unlocked Goal.
type GoalCheckpointInput struct {
	ID           string
	Title        string
	Kind         string
	Verified     bool
	EvidenceNote string
	WorkItemID   string
}

// GoalCheckpointVerificationInput records host-side proof for one checkpoint.
type GoalCheckpointVerificationInput struct {
	CheckpointID string
	Verified     bool
	EvidenceNote string
	WorkItemID   string
}

// GoalBoundaries encodes explicit guardrails governing autonomous Goal work.
type GoalBoundaries struct {
	WritePolicy string `json:"write_policy,omitempty"`
	BudgetCap   string `json:"budget_cap,omitempty"`
	QuietHours  string `json:"quiet_hours,omitempty"`
	Notes       string `json:"notes,omitempty"`
}

// Goal is a long-running brief with a host-owned acceptance contract.
type Goal struct {
	ID                    string
	TenantID              string
	OwnerActorID          string
	SourceIdeaID          string
	Title                 string
	Outcome               string
	Status                string
	Health                string
	HealthReason          string
	Cadence               string
	TargetDate            string
	ContractLocked        bool
	ContractRevision      int
	ContractLockedAt      *time.Time
	Checkpoints           []GoalCheckpoint
	Boundaries            GoalBoundaries
	LinkedWorkItemIDs     []string
	LinkedWorkItems       []LinkedWorkItemSummary
	ProgressPercent       int
	RecommendedNextAction string
	RecommendedNextStep   string
	NextStepNudge         string
	LastCheckinAt         *time.Time
	CreatedAt             time.Time
	UpdatedAt             time.Time
}

// GoalSummary aggregates high-level Goal progress metrics for the owner.
type GoalSummary struct {
	Active              int
	Achieved            int
	LockedContracts     int
	TotalCheckpoints    int
	VerifiedCheckpoints int
}

// GoalRecommendation is a workspace-grounded Goal suggestion generated in the user's locale.
type GoalRecommendation struct {
	SourceKey    string         `json:"source_key"`
	Title        string         `json:"title"`
	Outcome      string         `json:"outcome"`
	Rationale    string         `json:"rationale"`
	Cadence      string         `json:"cadence"`
	Checkpoints  []string       `json:"checkpoints"`
	Confidence   int            `json:"confidence"`
	SourceIdeaID string         `json:"source_idea_id,omitempty"`
	Evidence     []EvidenceItem `json:"evidence"`
}

// ListGoalsInput filters Goals and carries locale/refresh directives for recommendations.
type ListGoalsInput struct {
	StatusFilter   string
	Locale         string
	AcceptLanguage string
	Refresh        bool
}

// GoalListResult bundles filtered Goals with aggregate summary counters and recommendations.
type GoalListResult struct {
	Items           []Goal
	Summary         GoalSummary
	Recommendations []GoalRecommendation
	Locale          string
	SynthesisMode   string
}

// CreateGoalInput carries fields for creating a structured Goal brief.
type CreateGoalInput struct {
	Title          string
	Outcome        string
	Cadence        string
	TargetDate     string
	ContractLocked bool
	Checkpoints    []GoalCheckpointInput
	Boundaries     GoalBoundaries
}

// UpdateGoalInput carries partial updates, contract lock toggles, or proof verifications.
type UpdateGoalInput struct {
	Title                    *string
	Outcome                  *string
	Status                   *string
	Health                   *string
	Cadence                  *string
	TargetDate               *string
	ContractLocked           *bool
	ExpectedContractRevision *int
	Checkpoints              *[]GoalCheckpointInput
	CheckpointVerification   *GoalCheckpointVerificationInput
	Boundaries               *GoalBoundaries
	LinkWorkItemID           *string
	UnlinkWorkItemID         *string
	RecordCheckin            bool
}

// PromoteIdeaInput carries optional Goal overrides when promoting an Idea.
type PromoteIdeaInput struct {
	Title          *string
	Outcome        *string
	Cadence        *string
	TargetDate     *string
	ContractLocked *bool
	Checkpoints    *[]GoalCheckpointInput
	Boundaries     *GoalBoundaries
	Locale         string
	AcceptLanguage string
}

// PromoteIdeaResult returns both the promoted Idea and its newly created Goal.
type PromoteIdeaResult struct {
	Idea Idea
	Goal Goal
}

// SpawnGoalWorkItemInput defines parameters for atomically spawning and linking
// a Work Item under a Goal (and optional checkpoint).
type SpawnGoalWorkItemInput struct {
	Title           string
	Description     string
	Priority        string
	CheckpointID    string
	AssignAnotherMe bool
	OriginRoomID    string
	Locale          string
	AcceptLanguage  string
}

// SpawnGoalWorkItemResult bundles the refreshed Goal and newly created Work Item.
type SpawnGoalWorkItemResult struct {
	Goal     Goal
	WorkItem workitem.Item
}

// MomentProof attaches auditable status and digest evidence to a Moment card.
type MomentProof struct {
	Label  string
	Status string
	Digest string
	Detail string
}

// MomentRecommendedAction describes one human-first next step button on a Moment card.
type MomentRecommendedAction struct {
	Label      string `json:"label"`
	ActionKind string `json:"action_kind"`
	RoutePath  string `json:"route_path,omitempty"`
	RunPrompt  string `json:"run_prompt,omitempty"`
}

// MomentItem is one editorial entry in the private Moments feed.
type MomentItem struct {
	Key               string                   `json:"key"`
	Category          string                   `json:"category"`
	Kind              string                   `json:"kind"`
	Title             string                   `json:"title"`
	Summary           string                   `json:"summary"`
	Timestamp         time.Time                `json:"timestamp"`
	SourceLabel       string                   `json:"source_label"`
	SourceRef         string                   `json:"source_ref,omitempty"`
	RoutePath         string                   `json:"route_path,omitempty"`
	Proof             *MomentProof             `json:"proof,omitempty"`
	FeedbackAction    string                   `json:"feedback_action,omitempty"`
	FeedbackRuleID    string                   `json:"feedback_rule_id,omitempty"`
	IsNew             bool                     `json:"is_new,omitempty"`
	SnoozedUntil      *time.Time               `json:"snoozed_until,omitempty"`
	Muted             bool                     `json:"muted,omitempty"`
	PriorityScore     int                      `json:"priority_score,omitempty"`
	GoalID            string                   `json:"goal_id,omitempty"`
	EvidenceRefs      []EvidenceItem           `json:"evidence_refs,omitempty"`
	RecommendedAction *MomentRecommendedAction `json:"recommended_action,omitempty"`
	TopicSignature    string                   `json:"topic_signature,omitempty"`
	EntityAnchors     []string                 `json:"-"`
}

// FocusPriority is one of the top three daily anchors shown on the Moments masthead.
type FocusPriority struct {
	Rank        int
	Kind        string
	Title       string
	Subtitle    string
	StatusLabel string
	RoutePath   string
}

// DreamingRuleView summarizes one active or shadow Proactive Rule in Moments.
type DreamingRuleView struct {
	ID        string
	Text      string
	Status    string
	Source    string
	CreatedAt *time.Time
}

// MomentsMetrics summarizes live owner telemetry across Goals, Ideas, and rules.
type MomentsMetrics struct {
	ActiveGoals         int
	LockedContracts     int
	VerifiedCheckpoints int
	FreshIdeas          int
	CompletedWorkItems  int
	ActiveProactiveRule int
}

// MomentsEditionInput filters a Moments edition request by category, day, locale, and visibility.
type MomentsEditionInput struct {
	Category        string
	Day             string
	IncludeHidden   bool
	Locale          string
	AcceptLanguage  string
	Refresh         bool
	TZOffsetMinutes *int
}

// MomentsEditionResult is the assembled private editorial edition for one Human.
type MomentsEditionResult struct {
	EditionSlot      string
	ReferenceDay     string
	GeneratedAt      time.Time
	Headline         string
	SummaryNarration string
	Metrics          MomentsMetrics
	FocusPriorities  []FocusPriority
	Moments          []MomentItem
	OverflowMoments  []MomentItem
	CuratedCount     int
	DreamingRules    []DreamingRuleView
	LastSeenAt       *time.Time
	HiddenCount      int
	NewCount         int
	CluesCount       int
	Locale           string
	SynthesisMode    string
	GenerationSource string
	Generating       bool
	ModelName        string
	Highlights       []string
}

// RecordMomentFeedbackInput carries one preference action taken on a Moment card.
type RecordMomentFeedbackInput struct {
	MomentKey      string
	Action         string
	SubjectTitle   string
	MomentKind     string
	Note           string
	PromoteToRule  bool
	RuleText       string
	SnoozeHours    int
	Locale         string
	AcceptLanguage string
	TopicSignature string
	EntityAnchors  []string
}

// Curation stores the owner's explicit Personal Pulse focus, muted topics, and
// nightly/morning async synthesis schedule.
type Curation struct {
	FocusPrompt        string
	MutedTopics        []string
	AutoNightlyEnabled bool
	LocalMorningHour   int
	Timezone           string
	UpdatedAt          *time.Time
}

// UpdateCurationInput carries partial updates to the owner's Personal Pulse curation.
type UpdateCurationInput struct {
	FocusPrompt        *string
	MutedTopics        *[]string
	AutoNightlyEnabled *bool
	LocalMorningHour   *int
	Timezone           *string
}

// DreamCurationStatus is a lightweight read-only status summary for the Wiki
// DreamCurationCard so Wiki Home never fetches full Moments editions.
type DreamCurationStatus struct {
	ActiveProactiveRules int
	ShadowProactiveRules int
	CluesCount           int
	DreamingRules        []DreamingRuleView
	AutoNightlyEnabled   bool
	LocalMorningHour     int
	Timezone             string
	LastSynthesizedAt    *time.Time
	Generating           bool
}

// SynthesisRunSummary captures structured telemetry for one async or manual synthesis pass.
type SynthesisRunSummary struct {
	TenantID          string
	OwnerActorID      string
	EditionDay        string
	Locale            string
	GenerationSource  string
	ModelPath         string
	ModelName         string
	Duration          time.Duration
	CuratedCardsCount int
	IdeasCount        int
	GoalRecsCount     int
	DroppedUngrounded int
	JargonRewrites    int
	FallbackReason    string
}

// RecordMomentFeedbackResult reports persisted feedback and any clue, snooze, mute, rule, or Pocket Note write.
type RecordMomentFeedbackResult struct {
	MomentKey         string
	Action            string
	AppliedRuleID     string
	AppliedRuleText   string
	RecordedClue      bool
	SnoozedUntil      *time.Time
	Muted             bool
	SavedToPocketNote bool
	UpdatedAt         time.Time
}
