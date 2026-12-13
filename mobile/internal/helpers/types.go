// Package helpers implements pure-Go domain models, local intent recommendation,
// and lifecycle/privacy guardrails for LingerX My Helpers on Mobile.
package helpers

import (
	"strings"
	"time"
)

// Kind identifies the three novice-facing helper categories.
// Archived is a lifecycle state (ArchivedAt != nil), not a separate kind,
// so restoring an archived helper preserves its original kind.
type Kind string

const (
	KindGoal      Kind = "goal"
	KindOngoing   Kind = "ongoing"
	KindReference Kind = "reference"
)

// AllKinds lists the three supported helper kinds in display order.
var AllKinds = []Kind{KindGoal, KindOngoing, KindReference}

// NormalizeKind canonicalizes raw wire/user values into a valid Kind.
func NormalizeKind(raw string) (Kind, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "goal", "one_time_goal", "one_off", "one-off", "task", "project":
		return KindGoal, true
	case "ongoing", "ongoing_help", "long_term", "long-term", "routine", "recurring", "area":
		return KindOngoing, true
	case "reference", "on_demand_qa", "ask_anytime", "ask-anytime", "knowledge", "resource", "notes":
		return KindReference, true
	default:
		return "", false
	}
}

// WirePurpose returns the TeamHub OpenAPI HelperPurpose enum value.
func (k Kind) WirePurpose() string {
	switch k {
	case KindOngoing:
		return "ongoing_help"
	case KindReference:
		return "on_demand_qa"
	default:
		return "one_time_goal"
	}
}

// FollowUpPromptKey returns the i18n key for the single relevant follow-up
// question associated with each helper kind.
func FollowUpPromptKey(kind Kind) string {
	switch kind {
	case KindOngoing:
		return "helpers.followup.ongoing"
	case KindReference:
		return "helpers.followup.reference"
	default:
		return "helpers.followup.goal"
	}
}

// CollaborationRoom summarizes one shared room a helper participates in,
// allowing "remove from collaboration" independently of archiving or deleting.
type CollaborationRoom struct {
	RoomID      string `json:"room_id"`
	RoomName    string `json:"room_name"`
	RoomKind    string `json:"room_kind,omitempty"`
	CanRemove   bool   `json:"can_remove"`
	IsPrimaryDM bool   `json:"is_primary_dm,omitempty"`
}

// Goal represents one tracked objective under a helper.
// A single helper can carry multiple concurrent goals with parallel progress.
type Goal struct {
	ID                string    `json:"id"`
	WorkItemID        string    `json:"work_item_id,omitempty"`
	Title             string    `json:"title"`
	Description       string    `json:"description,omitempty"`
	DoneCriteria      string    `json:"done_criteria,omitempty"`
	Status            string    `json:"status"` // "active" | "running" | "waiting_decision" | "ready" | "completed"
	ParallelRunning   int       `json:"parallel_running,omitempty"`
	ParallelTotal     int       `json:"parallel_total,omitempty"`
	PendingDecisionID string    `json:"pending_decision_id,omitempty"`
	Summary           string    `json:"summary,omitempty"`
	ResultItems       []string  `json:"result_items,omitempty"`
	Lessons           []string  `json:"lessons,omitempty"`
	UpdatedAt         time.Time `json:"updated_at,omitempty"`
}

// IsRunning reports whether this goal currently has work in flight.
func (g Goal) IsRunning() bool {
	return strings.EqualFold(strings.TrimSpace(g.Status), "running") || g.ParallelRunning > 0
}

// IsCompleted reports whether this goal has been marked completed.
func (g Goal) IsCompleted() bool {
	return strings.EqualFold(strings.TrimSpace(g.Status), "completed")
}

// PendingDecision summarizes a real decision card awaiting user input on a helper.
type PendingDecision struct {
	DecisionID string    `json:"decision_id"`
	RoomID     string    `json:"room_id"`
	MessageID  string    `json:"message_id,omitempty"`
	Kind       string    `json:"kind,omitempty"`
	Title      string    `json:"title"`
	Summary    string    `json:"summary,omitempty"`
	Version    int64     `json:"version"`
	CreatedAt  time.Time `json:"created_at,omitempty"`
}

// Reminder summarizes a real recurring schedule attached to an ongoing helper.
// Reminders are never auto-enabled on creation, purpose change, or restore.
type Reminder struct {
	ID              string     `json:"id"`
	RoutineID       string     `json:"routine_id,omitempty"`
	RoomID          string     `json:"room_id,omitempty"`
	Name            string     `json:"name"`
	ScheduleSummary string     `json:"schedule_summary"`
	Instruction     string     `json:"instruction,omitempty"`
	Enabled         bool       `json:"enabled"`
	Revision        int64      `json:"revision,omitempty"`
	NextRunAt       *time.Time `json:"next_run_at,omitempty"`
	PausedByArchive bool       `json:"paused_by_archive,omitempty"`
}

// SourceNote summarizes a reference note/material with its citation/origin.
type SourceNote struct {
	ID              string    `json:"id"`
	DocumentID      string    `json:"document_id,omitempty"`
	Title           string    `json:"title"`
	Content         string    `json:"content"`
	Citation        string    `json:"citation,omitempty"`
	OriginRoomID    string    `json:"origin_room_id,omitempty"`
	OriginMessageID string    `json:"origin_message_id,omitempty"`
	UpdatedAt       time.Time `json:"updated_at,omitempty"`
}

// RecoveredDraft holds an offline-queued message that could not be sent because
// the target helper or room was archived on another device. It is surfaced for
// manual review/copy and is never auto-sent on reconnect or restore.
type RecoveredDraft struct {
	ID             string    `json:"id"`
	TenantID       string    `json:"tenant_id,omitempty"`
	HelperID       string    `json:"helper_id,omitempty"`
	RoomID         string    `json:"room_id,omitempty"`
	IdempotencyKey string    `json:"idempotency_key,omitempty"`
	Text           string    `json:"text"`
	ReasonCode     string    `json:"reason_code"` // "helper_archived" | "room_archived"
	CreatedAt      time.Time `json:"created_at"`
}

// Helper is the unified mobile projection of a real helper backed by TeamHub
// Agent/Room/WorkItem/Routine/Document capabilities (or authoritative server
// helper contract endpoints once integrated).
type Helper struct {
	ID                   string              `json:"id"`
	TenantID             string              `json:"tenant_id,omitempty"`
	AgentID              string              `json:"agent_id,omitempty"`
	RoomID               string              `json:"room_id,omitempty"`
	Name                 string              `json:"name"`
	Kind                 Kind                `json:"kind"`
	Description          string              `json:"description,omitempty"`
	Rule                 string              `json:"rule,omitempty"`
	AvatarKey            string              `json:"avatar_key,omitempty"`
	AvatarImageURL       string              `json:"avatar_image_url,omitempty"`
	ArchivedAt           *time.Time          `json:"archived_at,omitempty"`
	ReadOnly             bool                `json:"read_only,omitempty"`
	ActiveGoalCount      int                 `json:"active_goal_count"`
	RunningCount         int                 `json:"running_count"`
	PendingDecisionCount int                 `json:"pending_decision_count"`
	ActiveReminderCount  int                 `json:"active_reminder_count"`
	SourceCount          int                 `json:"source_count"`
	LatestSummary        string              `json:"latest_summary,omitempty"`
	UpdatedAt            time.Time           `json:"updated_at,omitempty"`
	Goals                []Goal              `json:"goals,omitempty"`
	PendingDecisions     []PendingDecision   `json:"pending_decisions,omitempty"`
	Reminders            []Reminder          `json:"reminders,omitempty"`
	Sources              []SourceNote        `json:"sources,omitempty"`
	ConfirmedLessons     []string            `json:"confirmed_lessons,omitempty"`
	CollaborationRooms   []CollaborationRoom `json:"collaboration_rooms,omitempty"`
	RecoveredDrafts      []RecoveredDraft    `json:"recovered_drafts,omitempty"`
	CanDelete            bool                `json:"can_delete,omitempty"`
}

// IsArchived reports whether this helper is currently archived (read-only).
func (h Helper) IsArchived() bool {
	return h.ArchivedAt != nil || h.ReadOnly
}

// MatchCandidate represents an existing active helper suggested for reuse.
type MatchCandidate struct {
	HelperID string  `json:"helper_id"`
	Name     string  `json:"name"`
	Kind     Kind    `json:"kind"`
	Score    float64 `json:"score"`
	Reason   string  `json:"reason,omitempty"`
}

// Recommendation is returned by the local intent recommendation engine.
type Recommendation struct {
	RecommendedKind Kind            `json:"recommended_kind"`
	SuggestedName   string          `json:"suggested_name"`
	FollowUpKey     string          `json:"follow_up_key"`
	ManualOverride  bool            `json:"manual_override"`
	Match           *MatchCandidate `json:"match,omitempty"`
}

// HandoffCandidateItem is one explicit item offered for opt-in handoff when
// completing a goal. Selected always defaults to false.
type HandoffCandidateItem struct {
	ID         string `json:"id"`
	Title      string `json:"title"`
	Detail     string `json:"detail"`
	SourceKind string `json:"source_kind"` // server HelperHandoffItemSourceKind or local fallback
	SourceRef  string `json:"source_ref,omitempty"`
	Selected   bool   `json:"selected"`
}

// HandoffTarget identifies a permitted active helper that can receive handed-off items.
type HandoffTarget struct {
	HelperID    string `json:"helper_id"`
	Name        string `json:"name"`
	Kind        Kind   `json:"kind"`
	Description string `json:"description,omitempty"`
	Rule        string `json:"rule,omitempty"`
	Summary     string `json:"summary,omitempty"`
	UpdatedAt   string `json:"updated_at,omitempty"`
	Permitted   bool   `json:"permitted"`
}

// CompletionHandoffPreview previews a goal completion and opt-in handoff choices.
type CompletionHandoffPreview struct {
	HelperID        string                 `json:"helper_id"`
	GoalID          string                 `json:"goal_id"`
	GoalTitle       string                 `json:"goal_title"`
	Recap           string                 `json:"recap"`
	CanComplete     bool                   `json:"can_complete"`
	BlockedReason   string                 `json:"blocked_reason,omitempty"`
	PreviewSource   string                 `json:"preview_source,omitempty"` // "server" | "local"
	PreviewToken    string                 `json:"preview_token,omitempty"`
	Items           []HandoffCandidateItem `json:"items"`
	Targets         []HandoffTarget        `json:"targets"`
	StaysActiveNote bool                   `json:"stays_active_note"`
}

// ArchiveDisposition describes an explicit user-selectable action during archive.
type ArchiveDisposition struct {
	ID          string `json:"id"` // "wait" | "stop_and_archive" | "archive_keep_drafts" | "pause_reminders_and_archive" | "archive"
	LabelKey    string `json:"label_key"`
	Destructive bool   `json:"destructive,omitempty"`
}

// ArchiveImpact summarizes everything affected before archiving a helper.
type ArchiveImpact struct {
	HelperID               string               `json:"helper_id"`
	HelperName             string               `json:"helper_name"`
	Kind                   Kind                 `json:"kind"`
	RunningCount           int                  `json:"running_count"`
	RunningItems           []string             `json:"running_items"`
	IncompleteGoalCount    int                  `json:"incomplete_goal_count"`
	IncompleteGoals        []string             `json:"incomplete_goals"`
	PendingDecisionCount   int                  `json:"pending_decision_count"`
	ActiveReminderCount    int                  `json:"active_reminder_count"`
	ActiveReminders        []string             `json:"active_reminders"`
	CollaborationRoomCount int                  `json:"collaboration_room_count"`
	CanArchiveImmediately  bool                 `json:"can_archive_immediately"`
	Dispositions           []ArchiveDisposition `json:"dispositions"`
}

// ReuseGoalDraft describes a new goal created strictly from user-confirmed lessons.
type ReuseGoalDraft struct {
	SourceHelperID      string   `json:"source_helper_id"`
	SourceHelperName    string   `json:"source_helper_name"`
	ConfirmedLessons    []string `json:"confirmed_lessons"`
	IncludeChatHistory  bool     `json:"include_chat_history"`  // Always false.
	CarryPermissions    bool     `json:"carry_permissions"`     // Always false.
	AutoEnableReminders bool     `json:"auto_enable_reminders"` // Always false.
}

// RestoreOptions carries explicit restore guardrails.
type RestoreOptions struct {
	BackfillMissedRuns  bool `json:"backfill_missed_runs"`  // Always false.
	AutoEnableReminders bool `json:"auto_enable_reminders"` // Always false.
}
