package pinnedwidget

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/wikisync"
)

// Panel kinds, template kinds, block kinds, action enums, and strict bounds for Live Panels.
const (
	PanelKindWidget    = "widget"
	PanelKindBriefing  = "briefing"
	PanelKindLivePanel = "live_panel"

	TemplateKindCustom            = "custom"
	TemplateKindDailyTodo         = "daily_todo"
	TemplateKindHabitTracker      = "habit_tracker"
	TemplateKindBriefingDashboard = "briefing_dashboard"
	TemplateKindQuickActions      = "quick_actions"

	RefreshStatusIdle       = "idle"
	RefreshStatusRefreshing = "refreshing"
	RefreshStatusSucceeded  = "succeeded"
	RefreshStatusFailed     = "failed"

	BlockKindTodoList     = "todo_list"
	BlockKindHabitTracker = "habit_tracker"
	BlockKindMetricGrid   = "metric_grid"
	BlockKindChart        = "chart"
	BlockKindActionBar    = "action_bar"
	BlockKindMarkdownNote = "markdown_note"

	ChartTypeLine  = "line"
	ChartTypeBar   = "bar"
	ChartTypeArea  = "area"
	ChartTypeTable = "table"

	ActionKindRunRoutine   = "run_routine"
	ActionKindInvokeSkill  = "invoke_skill"
	ActionKindSendPrompt   = "send_prompt"
	ActionKindRefreshPanel = "refresh_panel"

	ActionSafetyReadOnly         = "read_only"
	ActionSafetyRequiresApproval = "requires_approval"

	ActionRunStatusIdle            = "idle"
	ActionRunStatusSucceeded       = "succeeded"
	ActionRunStatusFailed          = "failed"
	ActionRunStatusPendingApproval = "pending_approval"

	MaxPanelSpecJSONBytes    = 64 * 1024
	MaxBlocksPerPanel        = 12
	MaxTodosPerBlock         = 50
	MaxHabitsPerBlock        = 20
	MaxMetricsPerBlock       = 12
	MaxPointsPerChart        = 31
	MaxActionsPerBlock       = 12
	MaxRepliesPerBlock       = 10
	MaxFilterTagsPerBlock    = 8
	MaxShareDescription      = 400
	MaxActiveSharesPerWidget = 20
	LivePanelSharePrefix     = "panel_share_"
)

// Sentinel errors and opaque share-token format enforced by Live Panel services.
var (
	safeBlockIDPattern      = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	habitDatePattern        = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
	LivePanelTokenPattern   = regexp.MustCompile(`^panel_share_[A-Za-z0-9_-]{43}$`)
	ErrRoutineNotFound      = errors.New("bound routine was not found or not accessible")
	ErrBlockNotFound        = errors.New("live panel block was not found")
	ErrActionNotFound       = errors.New("live panel action was not found")
	ErrApprovalRequired     = errors.New("explicit human approval is required before executing this action")
	ErrShareNotFound        = errors.New("live panel share was not found or has been revoked")
	ErrShareLimitReached    = errors.New("maximum number of active live panel shares reached")
	ErrLiveRefreshForbidden = errors.New("live refresh requires an authorized member of the owning tenant")
)

// SecretBlockedError wraps secret findings that hard-block Live Panel saves or shares.
type SecretBlockedError struct {
	Findings []wikisync.SecretFinding
}

func (e *SecretBlockedError) Error() string {
	return fmt.Sprintf("live panel content blocked by secret scanner (%d finding(s))", len(e.Findings))
}

func (e *SecretBlockedError) Unwrap() error {
	return ErrSensitiveSummary
}

// LivePanelTodoItem is one interactive item in a Daily Todo Panel block.
type LivePanelTodoItem struct {
	ID         string `json:"id"`
	Text       string `json:"text"`
	Done       bool   `json:"done"`
	Priority   string `json:"priority,omitempty"`
	DueLabel   string `json:"due_label,omitempty"`
	WorkItemID string `json:"work_item_id,omitempty"`
}

// LivePanelHabitDay stores one daily completion record in a habit's rolling history.
type LivePanelHabitDay struct {
	Date      string  `json:"date"`
	Completed bool    `json:"completed"`
	Value     float64 `json:"value"`
}

// LivePanelHabitItem tracks one habit, goal, or workout with streaks and progress.
type LivePanelHabitItem struct {
	ID              string              `json:"id"`
	Name            string              `json:"name"`
	Unit            string              `json:"unit"`
	TargetPerDay    float64             `json:"target_per_day"`
	CurrentToday    float64             `json:"current_today"`
	StreakDays      int                 `json:"streak_days"`
	BestStreak      int                 `json:"best_streak"`
	LastCheckinDate string              `json:"last_checkin_date,omitempty"`
	History         []LivePanelHabitDay `json:"history,omitempty"`
}

// LivePanelMetric is one KPI tile inside a metric_grid block.
type LivePanelMetric struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Value       string `json:"value"`
	Delta       string `json:"delta,omitempty"`
	Tone        string `json:"tone,omitempty"`
	SourceLabel string `json:"source_label,omitempty"`
}

// LivePanelChartPoint is one data point in a chart block.
type LivePanelChartPoint struct {
	Label    string  `json:"label"`
	Value    float64 `json:"value"`
	Category string  `json:"category,omitempty"`
	Note     string  `json:"note,omitempty"`
}

// LivePanelAction is one declarative, approval-aware button in an action_bar block.
type LivePanelAction struct {
	ID            string     `json:"id"`
	Label         string     `json:"label"`
	Description   string     `json:"description,omitempty"`
	ActionKind    string     `json:"action_kind"`
	SafetyLevel   string     `json:"safety_level"`
	RoutineID     string     `json:"routine_id,omitempty"`
	SkillID       string     `json:"skill_id,omitempty"`
	SkillVersion  string     `json:"skill_version,omitempty"`
	RoomID        string     `json:"room_id,omitempty"`
	Prompt        string     `json:"prompt,omitempty"`
	LastRunAt     *time.Time `json:"last_run_at,omitempty"`
	LastRunStatus string     `json:"last_run_status,omitempty"`
}

// LivePanelBlockReply records one local conversational revision or data drilldown on a block.
type LivePanelBlockReply struct {
	ID              string    `json:"id"`
	Prompt          string    `json:"prompt"`
	Mode            string    `json:"mode"`
	Answer          string    `json:"answer"`
	AssistantSource string    `json:"assistant_source,omitempty"`
	CreatedAt       time.Time `json:"created_at"`
}

// LivePanelBlock is one declarative, independently revisable module in a Live Panel.
type LivePanelBlock struct {
	ID            string                `json:"id"`
	Kind          string                `json:"kind"`
	Title         string                `json:"title"`
	TabKey        string                `json:"tab_key,omitempty"`
	FilterTags    []string              `json:"filter_tags,omitempty"`
	SyncWorkItems bool                  `json:"sync_work_items,omitempty"`
	Items         []LivePanelTodoItem   `json:"items,omitempty"`
	Habits        []LivePanelHabitItem  `json:"habits,omitempty"`
	Metrics       []LivePanelMetric     `json:"metrics,omitempty"`
	ChartType     string                `json:"chart_type,omitempty"`
	Unit          string                `json:"unit,omitempty"`
	Points        []LivePanelChartPoint `json:"points,omitempty"`
	Actions       []LivePanelAction     `json:"actions,omitempty"`
	Body          string                `json:"body,omitempty"`
	SourceLabel   string                `json:"source_label,omitempty"`
	Replies       []LivePanelBlockReply `json:"replies,omitempty"`
}

// LivePanelSpec is the validated, script-free declarative specification of a Live Panel.
type LivePanelSpec struct {
	Version      int              `json:"version"`
	TemplateKind string           `json:"template_kind"`
	Subtitle     string           `json:"subtitle,omitempty"`
	SourcePrompt string           `json:"source_prompt,omitempty"`
	ActiveTab    string           `json:"active_tab,omitempty"`
	ActiveFilter string           `json:"active_filter,omitempty"`
	Blocks       []LivePanelBlock `json:"blocks"`
}

// BlockReplyOperation carries explicit structured revisions on one target block.
type BlockReplyOperation struct {
	Kind         string   `json:"kind"`
	ChartType    string   `json:"chart_type,omitempty"`
	Title        string   `json:"title,omitempty"`
	TodoText     string   `json:"todo_text,omitempty"`
	TodoPriority string   `json:"todo_priority,omitempty"`
	HabitID      string   `json:"habit_id,omitempty"`
	TargetPerDay *float64 `json:"target_per_day,omitempty"`
	NoteAppend   string   `json:"note_append,omitempty"`
}

// BlockReplyInput describes a single-block Reply request.
type BlockReplyInput struct {
	ExpectedUpdatedAt time.Time
	BlockID           string
	Prompt            string
	Mode              string
	Operation         *BlockReplyOperation
}

// PanelShare represents a persisted Public Garden share record for a Live Panel.
type PanelShare struct {
	ID                   string
	TenantID             string
	WidgetID             string
	OwnerActorID         string
	ShareToken           string // populated only on initial creation
	Title                string
	Description          string
	SnapshotSpec         *LivePanelSpec
	SnapshotHTML         string
	CompanionSlug        string
	CompanionPublicURL   string
	AllowTeamLiveRefresh bool
	CreatedAt            time.Time
	UpdatedAt            time.Time
}

// SharedPanelRecord joins a share row with its live underlying widget for read/live-refresh.
type SharedPanelRecord struct {
	Share             PanelShare
	LiveTitle         string
	LiveTemplateKind  string
	LiveSpec          *LivePanelSpec
	LiveHTML          string
	LiveLastRefreshed *time.Time
	LiveUpdatedAt     time.Time
}

// NewLivePanelShareToken generates a cryptographically random opaque share token and its SHA-256 hash.
func NewLivePanelShareToken() (string, []byte, error) {
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return "", nil, err
	}
	token := LivePanelSharePrefix + base64.RawURLEncoding.EncodeToString(secret)
	sum := sha256.Sum256([]byte(token))
	return token, sum[:], nil
}

// HashLivePanelShareToken hashes a validated share token for constant-shape database lookup.
func HashLivePanelShareToken(token string) ([]byte, error) {
	trimmed := strings.TrimSpace(token)
	if !LivePanelTokenPattern.MatchString(trimmed) {
		return nil, ErrShareNotFound
	}
	sum := sha256.Sum256([]byte(trimmed))
	return sum[:], nil
}

// ValidatePanelKind checks panel_kind enum values.
func ValidatePanelKind(raw string) (string, error) {
	switch strings.TrimSpace(raw) {
	case "", PanelKindWidget:
		return PanelKindWidget, nil
	case PanelKindBriefing:
		return PanelKindBriefing, nil
	case PanelKindLivePanel:
		return PanelKindLivePanel, nil
	default:
		return "", fmt.Errorf("%w: panel_kind must be widget, briefing, or live_panel", ErrInvalidInput)
	}
}

// ValidateTemplateKind checks template_kind enum values.
func ValidateTemplateKind(raw string) (string, error) {
	switch strings.TrimSpace(raw) {
	case "", TemplateKindCustom:
		return TemplateKindCustom, nil
	case TemplateKindDailyTodo:
		return TemplateKindDailyTodo, nil
	case TemplateKindHabitTracker:
		return TemplateKindHabitTracker, nil
	case TemplateKindBriefingDashboard:
		return TemplateKindBriefingDashboard, nil
	case TemplateKindQuickActions:
		return TemplateKindQuickActions, nil
	default:
		return "", fmt.Errorf("%w: invalid template_kind", ErrInvalidInput)
	}
}

// DefaultTitleForTemplate returns a clear default title for each built-in template.
func DefaultTitleForTemplate(templateKind string) string {
	switch templateKind {
	case TemplateKindDailyTodo:
		return "Daily To-Do List"
	case TemplateKindHabitTracker:
		return "Habit & Workout Tracker"
	case TemplateKindBriefingDashboard:
		return "Morning Briefing & Metrics"
	case TemplateKindQuickActions:
		return "Quick Actions Bar"
	default:
		return "Live Panel"
	}
}

// BuildTemplateSpec constructs a high-consistency declarative LivePanelSpec for one of the 4 templates or custom prompt.
func BuildTemplateSpec(templateKind, prompt string, now time.Time) *LivePanelSpec {
	if now.IsZero() {
		now = time.Now().UTC()
	}
	today := now.UTC().Format("2006-01-02")
	cleanPrompt := sanitizeMultilineText(prompt, 1000)

	days := make([]LivePanelHabitDay, 0, 7)
	dayLabels := make([]string, 0, 7)
	for offset := 6; offset >= 0; offset-- {
		d := now.UTC().AddDate(0, 0, -offset)
		days = append(days, LivePanelHabitDay{
			Date:      d.Format("2006-01-02"),
			Completed: offset > 0 && offset != 3,
			Value:     map[bool]float64{true: 1, false: 0}[offset > 0 && offset != 3],
		})
		dayLabels = append(dayLabels, d.Format("Mon"))
	}

	switch templateKind {
	case TemplateKindDailyTodo:
		items := []LivePanelTodoItem{
			{ID: "todo_1", Text: "Review priority decisions and assistant updates", Done: false, Priority: "high", DueLabel: "Today"},
			{ID: "todo_2", Text: "Finish key deep-work deliverable", Done: false, Priority: "medium", DueLabel: "Today"},
			{ID: "todo_3", Text: "Plan tomorrow's focus list", Done: false, Priority: "low", DueLabel: "Evening"},
		}
		if cleanPrompt != "" {
			items = append([]LivePanelTodoItem{{
				ID:       "todo_focus",
				Text:     truncateRunes(cleanPrompt, 200),
				Done:     false,
				Priority: "high",
				DueLabel: "Today",
			}}, items...)
		}
		return &LivePanelSpec{
			Version:      1,
			TemplateKind: TemplateKindDailyTodo,
			Subtitle:     "Check off tasks inline and stay synced with assistant to-dos",
			SourcePrompt: cleanPrompt,
			Blocks: []LivePanelBlock{
				{
					ID:            "blk_todos",
					Kind:          BlockKindTodoList,
					Title:         "Today's To-Dos",
					SyncWorkItems: true,
					Items:         items,
				},
				{
					ID:    "blk_todo_actions",
					Kind:  BlockKindActionBar,
					Title: "Assistant Sync",
					Actions: []LivePanelAction{
						{
							ID:          "act_sync_todos",
							Label:       "Sync Assistant To-Dos",
							Description: "Pull open assistant work items into this checklist",
							ActionKind:  ActionKindRefreshPanel,
							SafetyLevel: ActionSafetyReadOnly,
						},
						{
							ID:          "act_prioritize_todos",
							Label:       "Ask Assistant to Prioritize",
							Description: "Send today's open checklist to your active Room for ordering",
							ActionKind:  ActionKindSendPrompt,
							SafetyLevel: ActionSafetyRequiresApproval,
							Prompt:      "Review my open Daily To-Do Live Panel tasks and suggest the top 3 priorities for today.",
						},
					},
				},
			},
		}

	case TemplateKindHabitTracker:
		habits := []LivePanelHabitItem{
			{
				ID:              "hab_move",
				Name:            "Morning Workout",
				Unit:            "min",
				TargetPerDay:    30,
				CurrentToday:    0,
				StreakDays:      5,
				BestStreak:      12,
				LastCheckinDate: now.UTC().AddDate(0, 0, -1).Format("2006-01-02"),
				History:         cloneHabitDays(days),
			},
			{
				ID:              "hab_focus",
				Name:            "Deep Reading",
				Unit:            "min",
				TargetPerDay:    25,
				CurrentToday:    25,
				StreakDays:      7,
				BestStreak:      14,
				LastCheckinDate: today,
				History:         cloneHabitDays(days),
			},
			{
				ID:              "hab_hydrate",
				Name:            "Hydration",
				Unit:            "cups",
				TargetPerDay:    8,
				CurrentToday:    4,
				StreakDays:      4,
				BestStreak:      10,
				LastCheckinDate: today,
				History:         cloneHabitDays(days),
			},
		}
		if cleanPrompt != "" {
			habits = append([]LivePanelHabitItem{{
				ID:           "hab_custom",
				Name:         truncateRunes(cleanPrompt, 72),
				Unit:         "sessions",
				TargetPerDay: 1,
				CurrentToday: 0,
				StreakDays:   0,
				BestStreak:   0,
				History:      cloneHabitDays(days),
			}}, habits...)
		}
		points := make([]LivePanelChartPoint, 0, 7)
		sampleCounts := []float64{2, 3, 2, 1, 3, 3, 2}
		for i, lbl := range dayLabels {
			points = append(points, LivePanelChartPoint{
				Label:    lbl,
				Value:    sampleCounts[i],
				Category: "habits",
			})
		}
		return &LivePanelSpec{
			Version:      1,
			TemplateKind: TemplateKindHabitTracker,
			Subtitle:     "Daily check-ins, active streaks, and 7-day consistency",
			SourcePrompt: cleanPrompt,
			Blocks: []LivePanelBlock{
				{
					ID:     "blk_habits",
					Kind:   BlockKindHabitTracker,
					Title:  "Daily Check-Ins",
					Habits: habits,
				},
				{
					ID:        "blk_habit_chart",
					Kind:      BlockKindChart,
					Title:     "7-Day Completion Trend",
					ChartType: ChartTypeBar,
					Unit:      "habits",
					Points:    points,
				},
			},
		}

	case TemplateKindBriefingDashboard:
		sampleValues := []float64{4, 7, 5, 9, 12, 8, 10}
		sampleCategories := []string{"engineering", "engineering", "operations", "engineering", "operations", "personal", "engineering"}
		points := make([]LivePanelChartPoint, 0, 7)
		for i, lbl := range dayLabels {
			note := ""
			if i == 4 {
				note = "Weekly peak activity"
			}
			points = append(points, LivePanelChartPoint{
				Label:    lbl,
				Value:    sampleValues[i],
				Category: sampleCategories[i],
				Note:     note,
			})
		}
		digestBody := "- Morning digest ready. Bind an Automation to keep this board fresh automatically.\n- Use tabs and filters above to switch between KPI overview, source highlights, and refresh actions."
		if cleanPrompt != "" {
			digestBody = fmt.Sprintf("Focus: %s\n\n%s", cleanPrompt, digestBody)
		}
		return &LivePanelSpec{
			Version:      1,
			TemplateKind: TemplateKindBriefingDashboard,
			Subtitle:     "Multi-source briefing metrics, trend charts, and filterable tabs",
			SourcePrompt: cleanPrompt,
			ActiveTab:    "overview",
			ActiveFilter: "all",
			Blocks: []LivePanelBlock{
				{
					ID:         "blk_kpis",
					Kind:       BlockKindMetricGrid,
					Title:      "Key Signals",
					TabKey:     "overview",
					FilterTags: []string{"engineering", "operations"},
					Metrics: []LivePanelMetric{
						{ID: "met_open", Label: "Open Work Items", Value: "0", Tone: "neutral", SourceLabel: "TeamHub"},
						{ID: "met_auto", Label: "Active Automations", Value: "0", Tone: "positive", SourceLabel: "Routines"},
						{ID: "met_fresh", Label: "Data Freshness", Value: "Ready", Tone: "positive", SourceLabel: "Panel"},
					},
				},
				{
					ID:         "blk_trend",
					Kind:       BlockKindChart,
					Title:      "7-Day Signal Velocity",
					TabKey:     "overview",
					FilterTags: []string{"engineering", "operations", "personal"},
					ChartType:  ChartTypeLine,
					Unit:       "signals",
					Points:     points,
				},
				{
					ID:          "blk_digest",
					Kind:        BlockKindMarkdownNote,
					Title:       "Source Digest",
					TabKey:      "signals",
					FilterTags:  []string{"engineering", "operations"},
					SourceLabel: "Multi-Source Briefing",
					Body:        digestBody,
				},
				{
					ID:     "blk_dash_actions",
					Kind:   BlockKindActionBar,
					Title:  "Freshness Controls",
					TabKey: "actions",
					Actions: []LivePanelAction{
						{
							ID:          "act_refresh_briefing",
							Label:       "Refresh Metrics Now",
							Description: "Re-hydrate live metrics and trigger any bound Automation",
							ActionKind:  ActionKindRefreshPanel,
							SafetyLevel: ActionSafetyReadOnly,
						},
					},
				},
			},
		}

	case TemplateKindQuickActions:
		actions := []LivePanelAction{
			{
				ID:          "act_refresh_panel",
				Label:       "Refresh Panel Status",
				Description: "Read-only freshness check with zero side effects",
				ActionKind:  ActionKindRefreshPanel,
				SafetyLevel: ActionSafetyReadOnly,
			},
			{
				ID:          "act_daily_brief",
				Label:       "Run Morning Digest Prompt",
				Description: "Send a structured morning summary request into your Room (approval required)",
				ActionKind:  ActionKindSendPrompt,
				SafetyLevel: ActionSafetyRequiresApproval,
				Prompt:      "Summarize active blockers, unread decisions, and top priorities for today.",
			},
		}
		if cleanPrompt != "" {
			actions = append([]LivePanelAction{{
				ID:          "act_custom_prompt",
				Label:       truncateRunes(cleanPrompt, 48),
				Description: "Declarative action created from your prompt (approval required)",
				ActionKind:  ActionKindSendPrompt,
				SafetyLevel: ActionSafetyRequiresApproval,
				Prompt:      cleanPrompt,
			}}, actions...)
		}
		return &LivePanelSpec{
			Version:      1,
			TemplateKind: TemplateKindQuickActions,
			Subtitle:     "One-click Automations, verified Skills, and approval-guarded commands",
			SourcePrompt: cleanPrompt,
			Blocks: []LivePanelBlock{
				{
					ID:      "blk_quick_actions",
					Kind:    BlockKindActionBar,
					Title:   "Quick Actions",
					Actions: actions,
				},
				{
					ID:          "blk_action_notes",
					Kind:        BlockKindMarkdownNote,
					Title:       "Safety Guardrails",
					SourceLabel: "LingerX Policy",
					Body:        "- Read-only refresh actions run immediately.\n- Write prompts, verified Skills, and outbound commands always pause for explicit approval.",
				},
			},
		}

	default:
		noteBody := "Describe what this interactive page tracks or click Reply on any block to evolve it."
		if cleanPrompt != "" {
			noteBody = cleanPrompt
		}
		return &LivePanelSpec{
			Version:      1,
			TemplateKind: TemplateKindCustom,
			Subtitle:     "Persistent interactive page",
			SourcePrompt: cleanPrompt,
			Blocks: []LivePanelBlock{
				{
					ID:          "blk_overview",
					Kind:        BlockKindMarkdownNote,
					Title:       "Overview",
					SourceLabel: "Live Panel",
					Body:        noteBody,
				},
				{
					ID:            "blk_checklist",
					Kind:          BlockKindTodoList,
					Title:         "Action Items",
					SyncWorkItems: false,
					Items: []LivePanelTodoItem{
						{ID: "todo_1", Text: "Refine this panel with per-block Reply", Done: false, Priority: "medium"},
					},
				},
				{
					ID:    "blk_actions",
					Kind:  BlockKindActionBar,
					Title: "Quick Actions",
					Actions: []LivePanelAction{
						{
							ID:          "act_refresh",
							Label:       "Refresh Panel",
							Description: "Update freshness timestamp and bound Automation status",
							ActionKind:  ActionKindRefreshPanel,
							SafetyLevel: ActionSafetyReadOnly,
						},
					},
				},
			},
		}
	}
}

func cloneHabitDays(days []LivePanelHabitDay) []LivePanelHabitDay {
	out := make([]LivePanelHabitDay, len(days))
	copy(out, days)
	return out
}

// ValidateAndEncodePanelSpec validates every field, enforces strict bounds, and scans for credentials/secrets.
func ValidateAndEncodePanelSpec(spec *LivePanelSpec) ([]byte, *LivePanelSpec, error) {
	if spec == nil {
		return []byte("{}"), nil, nil
	}
	templateKind, err := ValidateTemplateKind(spec.TemplateKind)
	if err != nil {
		return nil, nil, err
	}
	if spec.Version != 0 && spec.Version != 1 {
		return nil, nil, fmt.Errorf("%w: panel_spec.version must be 1", ErrInvalidInput)
	}
	if len(spec.Blocks) == 0 || len(spec.Blocks) > MaxBlocksPerPanel {
		return nil, nil, fmt.Errorf("%w: panel_spec.blocks must contain 1 to %d blocks", ErrInvalidInput, MaxBlocksPerPanel)
	}
	normalized := &LivePanelSpec{
		Version:      1,
		TemplateKind: templateKind,
		Subtitle:     strings.TrimSpace(spec.Subtitle),
		SourcePrompt: strings.TrimSpace(spec.SourcePrompt),
		ActiveTab:    strings.TrimSpace(spec.ActiveTab),
		ActiveFilter: strings.TrimSpace(spec.ActiveFilter),
		Blocks:       make([]LivePanelBlock, 0, len(spec.Blocks)),
	}
	if err := validateLineField("panel_spec.subtitle", normalized.Subtitle, 200); err != nil {
		return nil, nil, err
	}
	if err := validateMultilineField("panel_spec.source_prompt", normalized.SourcePrompt, 1000); err != nil {
		return nil, nil, err
	}
	if err := validateLineField("panel_spec.active_tab", normalized.ActiveTab, 64); err != nil {
		return nil, nil, err
	}
	if err := validateLineField("panel_spec.active_filter", normalized.ActiveFilter, 64); err != nil {
		return nil, nil, err
	}

	seenBlockIDs := make(map[string]struct{}, len(spec.Blocks))
	for _, rawBlock := range spec.Blocks {
		blk, err := validatePanelBlock(rawBlock)
		if err != nil {
			return nil, nil, err
		}
		if _, dup := seenBlockIDs[blk.ID]; dup {
			return nil, nil, fmt.Errorf("%w: duplicate block id %q", ErrInvalidInput, blk.ID)
		}
		seenBlockIDs[blk.ID] = struct{}{}
		normalized.Blocks = append(normalized.Blocks, blk)
	}

	rawBytes, err := json.Marshal(normalized)
	if err != nil {
		return nil, nil, err
	}
	if len(rawBytes) > MaxPanelSpecJSONBytes || estimatePGJSONBTextBytes(rawBytes) > MaxPanelSpecJSONBytes {
		return nil, nil, fmt.Errorf("%w: panel_spec exceeds %d bytes", ErrPayloadTooLarge, MaxPanelSpecJSONBytes)
	}
	if findings := scanLivePanelSecrets("panel_spec.json", string(rawBytes)); len(findings) > 0 {
		return nil, nil, &SecretBlockedError{Findings: findings}
	}
	return rawBytes, normalized, nil
}

// estimatePGJSONBTextBytes computes the serialized byte length produced by
// PostgreSQL's jsonb::text cast, which inserts one space after every structural
// ':' and ',' outside JSON string literals AND formats JSON numbers using
// PostgreSQL numeric fixed-point decimal notation (expanding scientific
// notation like 9.99999993922529e-39 from 20 bytes to 55 bytes).
func estimatePGJSONBTextBytes(compactJSON []byte) int {
	extra := 0
	inString := false
	escaped := false
	n := len(compactJSON)
	for i := 0; i < n; i++ {
		b := compactJSON[i]
		if inString {
			if escaped {
				escaped = false
				continue
			}
			if b == '\\' {
				escaped = true
				continue
			}
			if b == '"' {
				inString = false
			}
			continue
		}
		switch {
		case b == '"':
			inString = true
		case b == ':' || b == ',':
			extra++
		case b == '-' || (b >= '0' && b <= '9'):
			start := i
			for i+1 < n && isJSONNumberChar(compactJSON[i+1]) {
				i++
			}
			numToken := compactJSON[start : i+1]
			pgLen := estimatePGNumericTextBytes(numToken)
			if pgLen > len(numToken) {
				extra += pgLen - len(numToken)
			}
		}
		if len(compactJSON)+extra > MaxPanelSpecJSONBytes {
			return MaxPanelSpecJSONBytes + 1
		}
	}
	return len(compactJSON) + extra
}

func isJSONNumberChar(b byte) bool {
	return (b >= '0' && b <= '9') || b == '.' || b == 'e' || b == 'E' || b == '+' || b == '-'
}

// estimatePGNumericTextBytes returns an exact/conservative upper bound for the
// byte length of PostgreSQL numeric_out(numToken) inside jsonb::text.
func estimatePGNumericTextBytes(numToken []byte) int {
	if len(numToken) == 0 {
		return 0
	}
	eIdx := -1
	for i, b := range numToken {
		if b == 'e' || b == 'E' {
			eIdx = i
			break
		}
	}
	if eIdx < 0 {
		return len(numToken)
	}
	mantissa := numToken[:eIdx]
	expPart := numToken[eIdx+1:]
	exp, err := strconv.ParseInt(string(expPart), 10, 64)
	if err != nil {
		// Huge exponent overflow: guaranteed to exceed MaxPanelSpecJSONBytes.
		return MaxPanelSpecJSONBytes + 1
	}
	if exp > int64(MaxPanelSpecJSONBytes) || exp < -int64(MaxPanelSpecJSONBytes) {
		return MaxPanelSpecJSONBytes + 1
	}

	signLen := 0
	if len(mantissa) > 0 && mantissa[0] == '-' {
		signLen = 1
		mantissa = mantissa[1:]
	}
	dotIdx := -1
	for i, b := range mantissa {
		if b == '.' {
			dotIdx = i
			break
		}
	}
	var intLen, fracLen int
	if dotIdx < 0 {
		intLen = len(mantissa)
	} else {
		intLen = dotIdx
		fracLen = len(mantissa) - dotIdx - 1
	}

	expInt := int(exp)
	switch {
	case expInt < 0:
		scale := fracLen - expInt
		before := 1
		if intLen > -expInt {
			before = intLen + expInt
		}
		return signLen + before + 1 + scale
	case expInt > 0:
		if expInt >= fracLen {
			return signLen + intLen + expInt
		}
		return signLen + intLen + fracLen + 1
	default:
		if fracLen > 0 {
			return signLen + intLen + 1 + fracLen
		}
		return signLen + intLen
	}
}

func validatePanelBlock(raw LivePanelBlock) (LivePanelBlock, error) {
	id := strings.TrimSpace(raw.ID)
	if !safeBlockIDPattern.MatchString(id) {
		return LivePanelBlock{}, fmt.Errorf("%w: invalid block id", ErrInvalidInput)
	}
	title := strings.TrimSpace(raw.Title)
	if title == "" {
		return LivePanelBlock{}, fmt.Errorf("%w: block title is required", ErrInvalidInput)
	}
	if err := validateLineField("block.title", title, MaxTitleRunes); err != nil {
		return LivePanelBlock{}, err
	}
	tabKey := strings.TrimSpace(raw.TabKey)
	if err := validateLineField("block.tab_key", tabKey, 64); err != nil {
		return LivePanelBlock{}, err
	}
	sourceLabel := strings.TrimSpace(raw.SourceLabel)
	if err := validateLineField("block.source_label", sourceLabel, 64); err != nil {
		return LivePanelBlock{}, err
	}
	if len(raw.FilterTags) > MaxFilterTagsPerBlock {
		return LivePanelBlock{}, fmt.Errorf("%w: too many filter_tags", ErrInvalidInput)
	}
	var filterTags []string
	for _, tag := range raw.FilterTags {
		t := strings.TrimSpace(tag)
		if t == "" {
			continue
		}
		if err := validateLineField("block.filter_tags", t, 32); err != nil {
			return LivePanelBlock{}, err
		}
		filterTags = append(filterTags, t)
	}

	out := LivePanelBlock{
		ID:          id,
		Kind:        strings.TrimSpace(raw.Kind),
		Title:       title,
		TabKey:      tabKey,
		FilterTags:  filterTags,
		SourceLabel: sourceLabel,
	}

	switch out.Kind {
	case BlockKindTodoList:
		out.SyncWorkItems = raw.SyncWorkItems
		if len(raw.Items) > MaxTodosPerBlock {
			return LivePanelBlock{}, fmt.Errorf("%w: todo_list exceeds %d items", ErrInvalidInput, MaxTodosPerBlock)
		}
		out.Items = make([]LivePanelTodoItem, 0, len(raw.Items))
		seen := make(map[string]struct{}, len(raw.Items))
		for _, item := range raw.Items {
			itemID := strings.TrimSpace(item.ID)
			if !safeBlockIDPattern.MatchString(itemID) {
				return LivePanelBlock{}, fmt.Errorf("%w: invalid todo item id", ErrInvalidInput)
			}
			if _, dup := seen[itemID]; dup {
				return LivePanelBlock{}, fmt.Errorf("%w: duplicate todo item id", ErrInvalidInput)
			}
			seen[itemID] = struct{}{}
			text := strings.TrimSpace(item.Text)
			if text == "" {
				return LivePanelBlock{}, fmt.Errorf("%w: todo text is required", ErrInvalidInput)
			}
			if err := validateLineField("todo.text", text, 240); err != nil {
				return LivePanelBlock{}, err
			}
			priority := strings.TrimSpace(item.Priority)
			if priority == "" {
				priority = "medium"
			}
			if priority != "low" && priority != "medium" && priority != "high" {
				return LivePanelBlock{}, fmt.Errorf("%w: invalid todo priority", ErrInvalidInput)
			}
			dueLabel := strings.TrimSpace(item.DueLabel)
			if err := validateLineField("todo.due_label", dueLabel, 40); err != nil {
				return LivePanelBlock{}, err
			}
			workItemID := strings.TrimSpace(item.WorkItemID)
			if err := validateLineField("todo.work_item_id", workItemID, 128); err != nil {
				return LivePanelBlock{}, err
			}
			out.Items = append(out.Items, LivePanelTodoItem{
				ID:         itemID,
				Text:       text,
				Done:       item.Done,
				Priority:   priority,
				DueLabel:   dueLabel,
				WorkItemID: workItemID,
			})
		}

	case BlockKindHabitTracker:
		if len(raw.Habits) > MaxHabitsPerBlock {
			return LivePanelBlock{}, fmt.Errorf("%w: habit_tracker exceeds %d habits", ErrInvalidInput, MaxHabitsPerBlock)
		}
		out.Habits = make([]LivePanelHabitItem, 0, len(raw.Habits))
		seen := make(map[string]struct{}, len(raw.Habits))
		for _, h := range raw.Habits {
			hid := strings.TrimSpace(h.ID)
			if !safeBlockIDPattern.MatchString(hid) {
				return LivePanelBlock{}, fmt.Errorf("%w: invalid habit id", ErrInvalidInput)
			}
			if _, dup := seen[hid]; dup {
				return LivePanelBlock{}, fmt.Errorf("%w: duplicate habit id", ErrInvalidInput)
			}
			seen[hid] = struct{}{}
			name := strings.TrimSpace(h.Name)
			unit := strings.TrimSpace(h.Unit)
			if name == "" || unit == "" {
				return LivePanelBlock{}, fmt.Errorf("%w: habit name and unit are required", ErrInvalidInput)
			}
			if err := validateLineField("habit.name", name, 80); err != nil {
				return LivePanelBlock{}, err
			}
			if err := validateLineField("habit.unit", unit, 24); err != nil {
				return LivePanelBlock{}, err
			}
			if math.IsNaN(h.TargetPerDay) || math.IsInf(h.TargetPerDay, 0) || h.TargetPerDay < 1 || h.TargetPerDay > 10000 {
				return LivePanelBlock{}, fmt.Errorf("%w: habit target_per_day out of range", ErrInvalidInput)
			}
			if math.IsNaN(h.CurrentToday) || math.IsInf(h.CurrentToday, 0) || h.CurrentToday < 0 || h.CurrentToday > 10000 {
				return LivePanelBlock{}, fmt.Errorf("%w: habit current_today out of range", ErrInvalidInput)
			}
			if h.StreakDays < 0 || h.StreakDays > 3650 || h.BestStreak < 0 || h.BestStreak > 3650 {
				return LivePanelBlock{}, fmt.Errorf("%w: habit streak out of range", ErrInvalidInput)
			}
			lastDate := strings.TrimSpace(h.LastCheckinDate)
			if lastDate != "" && !habitDatePattern.MatchString(lastDate) {
				return LivePanelBlock{}, fmt.Errorf("%w: invalid habit last_checkin_date", ErrInvalidInput)
			}
			if len(h.History) > 14 {
				return LivePanelBlock{}, fmt.Errorf("%w: habit history exceeds 14 entries", ErrInvalidInput)
			}
			var history []LivePanelHabitDay
			for _, day := range h.History {
				ds := strings.TrimSpace(day.Date)
				if !habitDatePattern.MatchString(ds) {
					return LivePanelBlock{}, fmt.Errorf("%w: invalid habit history date", ErrInvalidInput)
				}
				if math.IsNaN(day.Value) || math.IsInf(day.Value, 0) || day.Value < 0 || day.Value > 10000 {
					return LivePanelBlock{}, fmt.Errorf("%w: invalid habit history value", ErrInvalidInput)
				}
				history = append(history, LivePanelHabitDay{Date: ds, Completed: day.Completed, Value: day.Value})
			}
			bestStreak := h.BestStreak
			if h.StreakDays > bestStreak {
				bestStreak = h.StreakDays
			}
			out.Habits = append(out.Habits, LivePanelHabitItem{
				ID:              hid,
				Name:            name,
				Unit:            unit,
				TargetPerDay:    h.TargetPerDay,
				CurrentToday:    h.CurrentToday,
				StreakDays:      h.StreakDays,
				BestStreak:      bestStreak,
				LastCheckinDate: lastDate,
				History:         history,
			})
		}

	case BlockKindMetricGrid:
		if len(raw.Metrics) > MaxMetricsPerBlock {
			return LivePanelBlock{}, fmt.Errorf("%w: metric_grid exceeds %d metrics", ErrInvalidInput, MaxMetricsPerBlock)
		}
		out.Metrics = make([]LivePanelMetric, 0, len(raw.Metrics))
		for _, m := range raw.Metrics {
			mid := strings.TrimSpace(m.ID)
			if !safeBlockIDPattern.MatchString(mid) {
				return LivePanelBlock{}, fmt.Errorf("%w: invalid metric id", ErrInvalidInput)
			}
			label := strings.TrimSpace(m.Label)
			value := strings.TrimSpace(m.Value)
			if label == "" || value == "" {
				return LivePanelBlock{}, fmt.Errorf("%w: metric label and value are required", ErrInvalidInput)
			}
			if err := validateLineField("metric.label", label, 64); err != nil {
				return LivePanelBlock{}, err
			}
			if err := validateLineField("metric.value", value, 64); err != nil {
				return LivePanelBlock{}, err
			}
			delta := strings.TrimSpace(m.Delta)
			if err := validateLineField("metric.delta", delta, 32); err != nil {
				return LivePanelBlock{}, err
			}
			src := strings.TrimSpace(m.SourceLabel)
			if err := validateLineField("metric.source_label", src, 48); err != nil {
				return LivePanelBlock{}, err
			}
			tone, err := validateMetricTone(strings.TrimSpace(m.Tone))
			if err != nil {
				return LivePanelBlock{}, err
			}
			if tone == "" {
				tone = "neutral"
			}
			out.Metrics = append(out.Metrics, LivePanelMetric{
				ID:          mid,
				Label:       label,
				Value:       value,
				Delta:       delta,
				Tone:        tone,
				SourceLabel: src,
			})
		}

	case BlockKindChart:
		chartType := strings.TrimSpace(raw.ChartType)
		if chartType == "" {
			chartType = ChartTypeLine
		}
		if chartType != ChartTypeLine && chartType != ChartTypeBar && chartType != ChartTypeArea && chartType != ChartTypeTable {
			return LivePanelBlock{}, fmt.Errorf("%w: invalid chart_type", ErrInvalidInput)
		}
		unit := strings.TrimSpace(raw.Unit)
		if err := validateLineField("chart.unit", unit, 24); err != nil {
			return LivePanelBlock{}, err
		}
		if len(raw.Points) > MaxPointsPerChart {
			return LivePanelBlock{}, fmt.Errorf("%w: chart exceeds %d points", ErrInvalidInput, MaxPointsPerChart)
		}
		points := make([]LivePanelChartPoint, 0, len(raw.Points))
		for _, pt := range raw.Points {
			lbl := strings.TrimSpace(pt.Label)
			if lbl == "" {
				return LivePanelBlock{}, fmt.Errorf("%w: chart point label is required", ErrInvalidInput)
			}
			if err := validateLineField("chart.point.label", lbl, 32); err != nil {
				return LivePanelBlock{}, err
			}
			if math.IsNaN(pt.Value) || math.IsInf(pt.Value, 0) {
				return LivePanelBlock{}, fmt.Errorf("%w: chart point value must be finite", ErrInvalidInput)
			}
			cat := strings.TrimSpace(pt.Category)
			if err := validateLineField("chart.point.category", cat, 32); err != nil {
				return LivePanelBlock{}, err
			}
			note := strings.TrimSpace(pt.Note)
			if err := validateLineField("chart.point.note", note, 120); err != nil {
				return LivePanelBlock{}, err
			}
			points = append(points, LivePanelChartPoint{
				Label:    lbl,
				Value:    pt.Value,
				Category: cat,
				Note:     note,
			})
		}
		out.ChartType = chartType
		out.Unit = unit
		out.Points = points

	case BlockKindActionBar:
		if len(raw.Actions) > MaxActionsPerBlock {
			return LivePanelBlock{}, fmt.Errorf("%w: action_bar exceeds %d actions", ErrInvalidInput, MaxActionsPerBlock)
		}
		out.Actions = make([]LivePanelAction, 0, len(raw.Actions))
		seen := make(map[string]struct{}, len(raw.Actions))
		for _, act := range raw.Actions {
			aid := strings.TrimSpace(act.ID)
			if !safeBlockIDPattern.MatchString(aid) {
				return LivePanelBlock{}, fmt.Errorf("%w: invalid action id", ErrInvalidInput)
			}
			if _, dup := seen[aid]; dup {
				return LivePanelBlock{}, fmt.Errorf("%w: duplicate action id", ErrInvalidInput)
			}
			seen[aid] = struct{}{}
			label := strings.TrimSpace(act.Label)
			if label == "" {
				return LivePanelBlock{}, fmt.Errorf("%w: action label is required", ErrInvalidInput)
			}
			if err := validateLineField("action.label", label, 64); err != nil {
				return LivePanelBlock{}, err
			}
			desc := strings.TrimSpace(act.Description)
			if err := validateLineField("action.description", desc, 160); err != nil {
				return LivePanelBlock{}, err
			}
			kind := strings.TrimSpace(act.ActionKind)
			if kind != ActionKindRunRoutine && kind != ActionKindInvokeSkill && kind != ActionKindSendPrompt && kind != ActionKindRefreshPanel {
				return LivePanelBlock{}, fmt.Errorf("%w: invalid action_kind", ErrInvalidInput)
			}
			safety := strings.TrimSpace(act.SafetyLevel)
			if safety == "" {
				if kind == ActionKindRefreshPanel {
					safety = ActionSafetyReadOnly
				} else {
					safety = ActionSafetyRequiresApproval
				}
			}
			if safety != ActionSafetyReadOnly && safety != ActionSafetyRequiresApproval {
				return LivePanelBlock{}, fmt.Errorf("%w: invalid safety_level", ErrInvalidInput)
			}
			// Fail-closed: mutating prompt, skill, or automation invocations always carry requires_approval.
			if safety != ActionSafetyRequiresApproval &&
				(kind == ActionKindRunRoutine || kind == ActionKindSendPrompt || kind == ActionKindInvokeSkill) {
				safety = ActionSafetyRequiresApproval
			}
			routineID := strings.TrimSpace(act.RoutineID)
			skillID := strings.TrimSpace(act.SkillID)
			skillVersion := strings.TrimSpace(act.SkillVersion)
			roomID := strings.TrimSpace(act.RoomID)
			prompt := strings.TrimSpace(act.Prompt)
			if err := validateLineField("action.routine_id", routineID, 128); err != nil {
				return LivePanelBlock{}, err
			}
			if err := validateLineField("action.skill_id", skillID, 128); err != nil {
				return LivePanelBlock{}, err
			}
			if err := validateLineField("action.skill_version", skillVersion, 64); err != nil {
				return LivePanelBlock{}, err
			}
			if err := validateLineField("action.room_id", roomID, 128); err != nil {
				return LivePanelBlock{}, err
			}
			if err := validateMultilineField("action.prompt", prompt, 1000); err != nil {
				return LivePanelBlock{}, err
			}
			runStatus := strings.TrimSpace(act.LastRunStatus)
			if runStatus != "" && runStatus != ActionRunStatusIdle && runStatus != ActionRunStatusSucceeded && runStatus != ActionRunStatusFailed && runStatus != ActionRunStatusPendingApproval {
				return LivePanelBlock{}, fmt.Errorf("%w: invalid last_run_status", ErrInvalidInput)
			}
			out.Actions = append(out.Actions, LivePanelAction{
				ID:            aid,
				Label:         label,
				Description:   desc,
				ActionKind:    kind,
				SafetyLevel:   safety,
				RoutineID:     routineID,
				SkillID:       skillID,
				SkillVersion:  skillVersion,
				RoomID:        roomID,
				Prompt:        prompt,
				LastRunAt:     act.LastRunAt,
				LastRunStatus: runStatus,
			})
		}

	case BlockKindMarkdownNote:
		body := strings.TrimSpace(raw.Body)
		if err := validateMultilineField("markdown_note.body", body, 4000); err != nil {
			return LivePanelBlock{}, err
		}
		out.Body = body

	default:
		return LivePanelBlock{}, fmt.Errorf("%w: invalid block kind %q", ErrInvalidInput, out.Kind)
	}

	if len(raw.Replies) > MaxRepliesPerBlock {
		raw.Replies = raw.Replies[len(raw.Replies)-MaxRepliesPerBlock:]
	}
	if len(raw.Replies) > 0 {
		out.Replies = make([]LivePanelBlockReply, 0, len(raw.Replies))
		for _, rep := range raw.Replies {
			rid := strings.TrimSpace(rep.ID)
			if !safeBlockIDPattern.MatchString(rid) {
				return LivePanelBlock{}, fmt.Errorf("%w: invalid reply id", ErrInvalidInput)
			}
			rPrompt := strings.TrimSpace(rep.Prompt)
			if rPrompt == "" {
				return LivePanelBlock{}, fmt.Errorf("%w: reply prompt is required", ErrInvalidInput)
			}
			if err := validateMultilineField("reply.prompt", rPrompt, 600); err != nil {
				return LivePanelBlock{}, err
			}
			rAnswer := strings.TrimSpace(rep.Answer)
			if err := validateMultilineField("reply.answer", rAnswer, 2000); err != nil {
				return LivePanelBlock{}, err
			}
			rMode := strings.TrimSpace(rep.Mode)
			if rMode != "revise" && rMode != "answer" {
				return LivePanelBlock{}, fmt.Errorf("%w: invalid reply mode", ErrInvalidInput)
			}
			rSrc := strings.TrimSpace(rep.AssistantSource)
			if rSrc != "" && rSrc != "local_model" && rSrc != "structured_engine" {
				return LivePanelBlock{}, fmt.Errorf("%w: invalid reply assistant_source", ErrInvalidInput)
			}
			out.Replies = append(out.Replies, LivePanelBlockReply{
				ID:              rid,
				Prompt:          rPrompt,
				Mode:            rMode,
				Answer:          rAnswer,
				AssistantSource: rSrc,
				CreatedAt:       rep.CreatedAt,
			})
		}
	}

	return out, nil
}

func validateLineField(field, value string, maxRunes int) error {
	if value == "" {
		return nil
	}
	if !utf8.ValidString(value) || hasControlRune(value) {
		return fmt.Errorf("%w: %s contains invalid characters", ErrInvalidInput, field)
	}
	if utf8.RuneCountInString(value) > maxRunes {
		return fmt.Errorf("%w: %s exceeds %d characters", ErrInvalidInput, field, maxRunes)
	}
	return nil
}

func validateMultilineField(field, value string, maxRunes int) error {
	if value == "" {
		return nil
	}
	if !utf8.ValidString(value) || hasDisallowedMultilineControl(value) {
		return fmt.Errorf("%w: %s contains invalid control characters", ErrInvalidInput, field)
	}
	if utf8.RuneCountInString(value) > maxRunes {
		return fmt.Errorf("%w: %s exceeds %d characters", ErrInvalidInput, field, maxRunes)
	}
	return nil
}

func hasDisallowedMultilineControl(value string) bool {
	for _, r := range value {
		if r == '\n' || r == '\r' || r == '\t' {
			continue
		}
		if unicode.IsControl(r) {
			return true
		}
	}
	return false
}

func sanitizeMultilineText(raw string, maxRunes int) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	var b strings.Builder
	for _, r := range trimmed {
		if r == '\n' || r == '\t' || !unicode.IsControl(r) {
			b.WriteRune(r)
		}
	}
	return truncateRunes(strings.TrimSpace(b.String()), maxRunes)
}

func truncateRunes(s string, maxRunes int) string {
	runes := []rune(strings.TrimSpace(s))
	if len(runes) <= maxRunes {
		return string(runes)
	}
	return strings.TrimSpace(string(runes[:maxRunes]))
}
