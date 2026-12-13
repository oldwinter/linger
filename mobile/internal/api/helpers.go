package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// --- Helper Purpose, Overview, Archive, Knowledge Sources, Handoffs & Intake (v1 Contract) ---

type HelperReference struct {
	ActorID       string  `json:"actor_id"`
	Name          string  `json:"name"`
	Description   string  `json:"description,omitempty"`
	AvatarKey     string  `json:"avatar_key,omitempty"`
	HelperPurpose *string `json:"helper_purpose,omitempty"`
	HelperRule    *string `json:"helper_rule,omitempty"`
	DirectRoomID  *string `json:"direct_room_id,omitempty"`
}

type HelperGoalSummary struct {
	ID                   string                `json:"id"`
	Number               int64                 `json:"number"`
	Title                string                `json:"title"`
	Description          string                `json:"description"`
	Kind                 string                `json:"kind"`
	State                string                `json:"state"`
	Resolution           *string               `json:"resolution,omitempty"`
	WaitReason           *string               `json:"wait_reason,omitempty"`
	Version              int64                 `json:"version"`
	OriginRoomID         *string               `json:"origin_room_id,omitempty"`
	WorkRoomID           *string               `json:"work_room_id,omitempty"`
	ActiveTaskStatus     *string               `json:"active_task_status,omitempty"`
	Deliverables         []WorkItemDeliverable `json:"deliverables"`
	PendingDecisionCount int                   `json:"pending_decision_count"`
	UnresolvedChildCount int                   `json:"unresolved_child_count"`
	CanComplete          bool                  `json:"can_complete"`
	UpdatedAt            time.Time             `json:"updated_at"`
}

type HelperPendingDecision struct {
	DecisionID string    `json:"decision_id"`
	RoomID     string    `json:"room_id"`
	RoomName   string    `json:"room_name"`
	MessageID  string    `json:"message_id"`
	Title      string    `json:"title,omitempty"`
	WorkItemID *string   `json:"work_item_id,omitempty"`
	CreatedAt  time.Time `json:"created_at"`
}

type HelperKnowledgeSource struct {
	ID                 string    `json:"id"`
	AgentActorID       string    `json:"agent_actor_id"`
	SourceKind         string    `json:"source_kind"` // "note" | "document" | "wiki_page"
	Title              string    `json:"title"`
	Content            string    `json:"content,omitempty"`
	DocumentID         *string   `json:"document_id,omitempty"`
	WikiPageKey        *string   `json:"wiki_page_key,omitempty"`
	ProvenanceLabel    string    `json:"provenance_label,omitempty"`
	SourceHandoffID    *string   `json:"source_handoff_id,omitempty"`
	SourceAgentActorID *string   `json:"source_agent_actor_id,omitempty"`
	SourceWorkItemID   *string   `json:"source_work_item_id,omitempty"`
	CreatedAt          time.Time `json:"created_at"`
	UpdatedAt          time.Time `json:"updated_at"`
}

type HelperKnowledgeSourceListResponse struct {
	Items []HelperKnowledgeSource `json:"items"`
}

type HelperKnowledgeSourceCreateRequest struct {
	SourceKind      string  `json:"source_kind"` // "note" | "document" | "wiki_page"
	Title           string  `json:"title,omitempty"`
	Content         string  `json:"content,omitempty"`
	DocumentID      *string `json:"document_id,omitempty"`
	WikiPageKey     *string `json:"wiki_page_key,omitempty"`
	ProvenanceLabel string  `json:"provenance_label,omitempty"`
}

type HelperHandoffItemInput struct {
	Title      string `json:"title"`
	Content    string `json:"content"`
	SourceKind string `json:"source_kind,omitempty"`
	SourceRef  string `json:"source_ref,omitempty"`
}

type HelperHandoffCandidate struct {
	CandidateID       string `json:"candidate_id"`
	Title             string `json:"title"`
	Content           string `json:"content"`
	SourceKind        string `json:"source_kind"`
	SourceRef         string `json:"source_ref,omitempty"`
	SelectedByDefault bool   `json:"selected_by_default"`
}

type HelperHandoffIsolationNotice struct {
	CopiesChatHistory  bool `json:"copies_chat_history"`
	CopiesCredentials  bool `json:"copies_credentials"`
	CopiesRoutines     bool `json:"copies_routines"`
	AltersSourceHelper bool `json:"alters_source_helper"`
}

type HelperHandoff struct {
	ID                        string                   `json:"id"`
	TenantID                  string                   `json:"tenant_id"`
	SourceAgentActorID        string                   `json:"source_agent_actor_id"`
	SourceAgentName           string                   `json:"source_agent_name"`
	SourceWorkItemID          *string                  `json:"source_work_item_id,omitempty"`
	TargetAgentActorID        string                   `json:"target_agent_actor_id"`
	TargetAgentName           string                   `json:"target_agent_name"`
	Mode                      string                   `json:"mode"` // "to_existing_helper" | "to_new_helper"
	ConfirmedPayloadSHA256    string                   `json:"confirmed_payload_sha256"`
	Items                     []HelperHandoffItemInput `json:"items"`
	CreatedKnowledgeSourceIDs []string                 `json:"created_knowledge_source_ids"`
	CreatedAt                 time.Time                `json:"created_at"`
}

type HelperHandoffListResponse struct {
	Items []HelperHandoff `json:"items"`
}

type HelperOverview struct {
	Agent            TenantAgent             `json:"agent"`
	DirectRoomID     *string                 `json:"direct_room_id,omitempty"`
	Goals            []HelperGoalSummary     `json:"goals"`
	PendingDecisions []HelperPendingDecision `json:"pending_decisions"`
	Routines         []Routine               `json:"routines"`
	KnowledgeSources []HelperKnowledgeSource `json:"knowledge_sources"`
	RecentHandoffs   []HelperHandoff         `json:"recent_handoffs"`
	ActiveRunCount   int                     `json:"active_run_count"`
	SharedRoomCount  int                     `json:"shared_room_count"`
}

type AgentArchiveActiveRun struct {
	RunID      string  `json:"run_id"`
	ContextKey string  `json:"context_key"`
	RoomID     *string `json:"room_id,omitempty"`
	TaskID     *string `json:"task_id,omitempty"`
	Status     string  `json:"status"` // "running" | "queued" | "steering"
}

type AgentArchiveOpenWorkItem struct {
	ID               string  `json:"id"`
	Number           int64   `json:"number"`
	Title            string  `json:"title"`
	Kind             string  `json:"kind"`
	State            string  `json:"state"`
	OriginRoomID     *string `json:"origin_room_id,omitempty"`
	WorkRoomID       *string `json:"work_room_id,omitempty"`
	ActiveTaskStatus *string `json:"active_task_status,omitempty"`
}

type AgentArchiveRoutineImpact struct {
	ID          string  `json:"id"`
	RoomID      string  `json:"room_id"`
	RoomName    string  `json:"room_name"`
	Name        string  `json:"name"`
	Enabled     bool    `json:"enabled"`
	CadenceKind *string `json:"cadence_kind,omitempty"`
	IsListener  bool    `json:"is_listener"`
}

type AgentArchiveSharedRoomImpact struct {
	RoomID                     string `json:"room_id"`
	RoomName                   string `json:"room_name"`
	EnabledMentionRoutineCount int    `json:"enabled_mention_routine_count"`
}

type AgentArchiveEffects struct {
	PreservesHistoryReadOnly     bool `json:"preserves_history_read_only"`
	PreservesSearch              bool `json:"preserves_search"`
	PausesDirectRoutines         bool `json:"pauses_direct_routines"`
	PreservesSharedRooms         bool `json:"preserves_shared_rooms"`
	AutoReopensRoutinesOnRestore bool `json:"auto_reopens_routines_on_restore"`
	ReplaysMissedWorkOnRestore   bool `json:"replays_missed_work_on_restore"`
}

type AgentArchivePreview struct {
	AgentActorID          string                         `json:"agent_actor_id"`
	Status                string                         `json:"status"`
	ConfigurationRevision int64                          `json:"configuration_revision"`
	DirectRoomID          *string                        `json:"direct_room_id,omitempty"`
	CanArchiveImmediately bool                           `json:"can_archive_immediately"`
	ActiveRuns            []AgentArchiveActiveRun        `json:"active_runs"`
	PendingDecisions      []HelperPendingDecision        `json:"pending_decisions"`
	OpenWorkItems         []AgentArchiveOpenWorkItem     `json:"open_work_items"`
	RoutinesToPause       []AgentArchiveRoutineImpact    `json:"routines_to_pause"`
	SharedRooms           []AgentArchiveSharedRoomImpact `json:"shared_rooms"`
	Effects               AgentArchiveEffects            `json:"effects"`
}

type AgentArchiveRequest struct {
	ExpectedConfigurationRevision int64  `json:"expected_configuration_revision"`
	ActiveRunPolicy               string `json:"active_run_policy,omitempty"`       // "block" | "cancel_and_archive"
	PendingDecisionPolicy         string `json:"pending_decision_policy,omitempty"` // "block" | "keep_open"
	OpenWorkPolicy                string `json:"open_work_policy,omitempty"`        // "keep_open" | "block" | "unassign"
}

type AgentArchiveResponse struct {
	Agent                  TenantAgent `json:"agent"`
	PausedRoutineIDs       []string    `json:"paused_routine_ids"`
	CanceledRunIDs         []string    `json:"canceled_run_ids"`
	UnassignedWorkItemIDs  []string    `json:"unassigned_work_item_ids"`
	KeptOpenWorkItemIDs    []string    `json:"kept_open_work_item_ids"`
	KeptPendingDecisionIDs []string    `json:"kept_pending_decision_ids"`
}

type AgentRestoreRequest struct {
	ExpectedConfigurationRevision int64 `json:"expected_configuration_revision"`
}

type AgentRestoreResponse struct {
	Agent                TenantAgent `json:"agent"`
	PausedRoutineCount   int         `json:"paused_routine_count"`
	OpenWorkItemCount    int         `json:"open_work_item_count"`
	PendingDecisionCount int         `json:"pending_decision_count"`
}

type HelperGoalCompleteRequest struct {
	ExpectedVersion int64   `json:"expected_version"`
	Summary         *string `json:"summary,omitempty"`
	Force           bool    `json:"force,omitempty"`
	ForceReason     *string `json:"force_reason,omitempty"`
}

type HelperGoalCompleteResponse struct {
	WorkItem                WorkItem          `json:"work_item"`
	Agent                   TenantAgent       `json:"agent"`
	SuggestedHandoffTargets []HelperReference `json:"suggested_handoff_targets"`
}

type HelperHandoffPreviewRequest struct {
	Mode               string                   `json:"mode"` // "to_existing_helper" | "to_new_helper"
	TargetAgentActorID *string                  `json:"target_agent_actor_id,omitempty"`
	WorkItemID         *string                  `json:"work_item_id,omitempty"`
	SelectedItems      []HelperHandoffItemInput `json:"selected_items,omitempty"`
}

type HelperHandoffPreview struct {
	SourceAgentActorID string                       `json:"source_agent_actor_id"`
	SourceAgentName    string                       `json:"source_agent_name"`
	Mode               string                       `json:"mode"`
	TargetAgentActorID *string                      `json:"target_agent_actor_id,omitempty"`
	TargetAgentName    *string                      `json:"target_agent_name,omitempty"`
	CandidateItems     []HelperHandoffCandidate     `json:"candidate_items"`
	ConfirmedItems     []HelperHandoffItemInput     `json:"confirmed_items"`
	PayloadSHA256      string                       `json:"payload_sha256"`
	IsolationNotice    HelperHandoffIsolationNotice `json:"isolation_notice"`
}

type HelperHandoffNewHelperSpec struct {
	Name             string              `json:"name"`
	Description      string              `json:"description,omitempty"`
	HelperPurpose    string              `json:"helper_purpose"`
	HelperRule       string              `json:"helper_rule,omitempty"`
	Instructions     string              `json:"instructions,omitempty"`
	AvatarKey        string              `json:"avatar_key,omitempty"`
	Runtime          *AgentRuntimeConfig `json:"runtime,omitempty"`
	InitialGoalTitle string              `json:"initial_goal_title,omitempty"`
	OpenDirectRoom   *bool               `json:"open_direct_room,omitempty"`
}

type HelperHandoffCommitRequest struct {
	Mode                   string                      `json:"mode"`
	ConfirmedPayloadSHA256 string                      `json:"confirmed_payload_sha256"`
	ConfirmedItems         []HelperHandoffItemInput    `json:"confirmed_items"`
	WorkItemID             *string                     `json:"work_item_id,omitempty"`
	TargetAgentActorID     *string                     `json:"target_agent_actor_id,omitempty"`
	NewHelper              *HelperHandoffNewHelperSpec `json:"new_helper,omitempty"`
}

type HelperHandoffCommitResponse struct {
	Handoff                 HelperHandoff           `json:"handoff"`
	TargetAgent             TenantAgent             `json:"target_agent"`
	DirectRoomID            *string                 `json:"direct_room_id,omitempty"`
	CreatedKnowledgeSources []HelperKnowledgeSource `json:"created_knowledge_sources"`
	CreatedWorkItem         *WorkItem               `json:"created_work_item,omitempty"`
}

type HelperIntakePlanRequest struct {
	Intent           string   `json:"intent"`
	PreferredPurpose *string  `json:"preferred_purpose,omitempty"`
	SourceRoomID     *string  `json:"source_room_id,omitempty"`
	SourceMessageIDs []string `json:"source_message_ids,omitempty"`
}

type HelperSimilarMatch struct {
	Helper      HelperReference `json:"helper"`
	MatchReason string          `json:"match_reason"`
}

type HelperConversationExtract struct {
	MessageID         string    `json:"message_id"`
	AuthorDisplayName string    `json:"author_display_name"`
	Excerpt           string    `json:"excerpt"`
	CreatedAt         time.Time `json:"created_at"`
}

type HelperPurposeOption struct {
	Purpose                        string `json:"purpose"`
	FollowUpField                  string `json:"follow_up_field"`
	CreatesEnabledRoutineByDefault bool   `json:"creates_enabled_routine_by_default"`
}

type HelperIntakePlanResponse struct {
	SelectedPurpose         string                      `json:"selected_purpose"`
	PurposeOptions          []HelperPurposeOption       `json:"purpose_options"`
	SimilarHelpers          []HelperSimilarMatch        `json:"similar_helpers"`
	ConversationExtracts    []HelperConversationExtract `json:"conversation_extracts"`
	DefaultRuntimeAvailable bool                        `json:"default_runtime_available"`
	ConsentRequired         bool                        `json:"consent_required"`
}

type HelperFromConversationRequest struct {
	Confirmed          bool                `json:"confirmed"`
	Action             string              `json:"action"` // "create_helper" | "reuse_helper"
	SourceRoomID       *string             `json:"source_room_id,omitempty"`
	SourceMessageIDs   []string            `json:"source_message_ids,omitempty"`
	ConfirmedSummary   string              `json:"confirmed_summary"`
	Name               string              `json:"name,omitempty"`
	HelperPurpose      string              `json:"helper_purpose,omitempty"`
	HelperRule         string              `json:"helper_rule,omitempty"`
	Description        string              `json:"description,omitempty"`
	Instructions       string              `json:"instructions,omitempty"`
	AvatarKey          string              `json:"avatar_key,omitempty"`
	Runtime            *AgentRuntimeConfig `json:"runtime,omitempty"`
	CreateInitialGoal  bool                `json:"create_initial_goal,omitempty"`
	InitialGoalTitle   string              `json:"initial_goal_title,omitempty"`
	TargetAgentActorID *string             `json:"target_agent_actor_id,omitempty"`
	ReuseMode          string              `json:"reuse_mode,omitempty"`
	GoalTitle          string              `json:"goal_title,omitempty"`
	NoteTitle          string              `json:"note_title,omitempty"`
}

type HelperFromConversationResponse struct {
	Action                 string                 `json:"action"`
	Agent                  TenantAgent            `json:"agent"`
	DirectRoomID           string                 `json:"direct_room_id"`
	CreatedWorkItem        *WorkItem              `json:"created_work_item,omitempty"`
	CreatedKnowledgeSource *HelperKnowledgeSource `json:"created_knowledge_source,omitempty"`
	PostedMessageID        *string                `json:"posted_message_id,omitempty"`
}

// ListTenantAgentsFiltered lists Tenant Agents with optional status ("active" | "archived" | "all"),
// purpose ("one_time_goal" | "ongoing_help" | "on_demand_qa"), and search query q.
func (c *Client) ListTenantAgentsFiltered(ctx context.Context, tenantID, status, purpose, query string) (TenantAgentPage, error) {
	q := url.Values{}
	if s := strings.TrimSpace(status); s != "" {
		q.Set("status", s)
	}
	if p := strings.TrimSpace(purpose); p != "" {
		q.Set("purpose", p)
	}
	if trimmed := strings.TrimSpace(query); trimmed != "" {
		q.Set("q", trimmed)
	}
	var out TenantAgentPage
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tenants/%s/agents%s", url.PathEscape(tenantID), BuildQuery(q)), nil, &out)
	return out, err
}

func (c *Client) GetHelperOverview(ctx context.Context, tenantID, agentID string) (HelperOverview, error) {
	var out HelperOverview
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tenants/%s/agents/%s/helper-overview", url.PathEscape(tenantID), url.PathEscape(agentID)), nil, &out)
	return out, err
}

func (c *Client) PreviewTenantAgentArchive(ctx context.Context, tenantID, agentID string) (AgentArchivePreview, error) {
	var out AgentArchivePreview
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tenants/%s/agents/%s/archive-preview", url.PathEscape(tenantID), url.PathEscape(agentID)), nil, &out)
	return out, err
}

func (c *Client) ArchiveTenantAgent(ctx context.Context, tenantID, agentID string, req AgentArchiveRequest, idempotencyKey string) (AgentArchiveResponse, error) {
	var out AgentArchiveResponse
	err := c.DoJSONWithHeaders(
		ctx,
		http.MethodPost,
		fmt.Sprintf("/v0/tenants/%s/agents/%s/archive", url.PathEscape(tenantID), url.PathEscape(agentID)),
		req,
		resolveIdempotencyHeaders(idempotencyKey),
		&out,
	)
	return out, err
}

func (c *Client) RestoreTenantAgent(ctx context.Context, tenantID, agentID string, req AgentRestoreRequest, idempotencyKey string) (AgentRestoreResponse, error) {
	var out AgentRestoreResponse
	err := c.DoJSONWithHeaders(
		ctx,
		http.MethodPost,
		fmt.Sprintf("/v0/tenants/%s/agents/%s/restore", url.PathEscape(tenantID), url.PathEscape(agentID)),
		req,
		resolveIdempotencyHeaders(idempotencyKey),
		&out,
	)
	return out, err
}

func (c *Client) CompleteHelperGoal(ctx context.Context, tenantID, agentID, workItemID string, req HelperGoalCompleteRequest, idempotencyKey string) (HelperGoalCompleteResponse, error) {
	var out HelperGoalCompleteResponse
	err := c.DoJSONWithHeaders(
		ctx,
		http.MethodPost,
		fmt.Sprintf("/v0/tenants/%s/agents/%s/goals/%s/complete", url.PathEscape(tenantID), url.PathEscape(agentID), url.PathEscape(workItemID)),
		req,
		resolveIdempotencyHeaders(idempotencyKey),
		&out,
	)
	return out, err
}

func (c *Client) ListHelperKnowledgeSources(ctx context.Context, tenantID, agentID string) (HelperKnowledgeSourceListResponse, error) {
	var out HelperKnowledgeSourceListResponse
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tenants/%s/agents/%s/knowledge-sources", url.PathEscape(tenantID), url.PathEscape(agentID)), nil, &out)
	return out, err
}

func (c *Client) CreateHelperKnowledgeSource(ctx context.Context, tenantID, agentID string, req HelperKnowledgeSourceCreateRequest, idempotencyKey string) (HelperKnowledgeSource, error) {
	var out HelperKnowledgeSource
	err := c.DoJSONWithHeaders(
		ctx,
		http.MethodPost,
		fmt.Sprintf("/v0/tenants/%s/agents/%s/knowledge-sources", url.PathEscape(tenantID), url.PathEscape(agentID)),
		req,
		resolveIdempotencyHeaders(idempotencyKey),
		&out,
	)
	return out, err
}

func (c *Client) DeleteHelperKnowledgeSource(ctx context.Context, tenantID, agentID, sourceID string) error {
	return c.DoJSON(ctx, http.MethodDelete, fmt.Sprintf("/v0/tenants/%s/agents/%s/knowledge-sources/%s", url.PathEscape(tenantID), url.PathEscape(agentID), url.PathEscape(sourceID)), nil, nil)
}

func (c *Client) PreviewHelperHandoff(ctx context.Context, tenantID, agentID string, req HelperHandoffPreviewRequest) (HelperHandoffPreview, error) {
	var out HelperHandoffPreview
	err := c.DoJSON(ctx, http.MethodPost, fmt.Sprintf("/v0/tenants/%s/agents/%s/handoffs/preview", url.PathEscape(tenantID), url.PathEscape(agentID)), req, &out)
	return out, err
}

func (c *Client) ListHelperHandoffs(ctx context.Context, tenantID, agentID string) (HelperHandoffListResponse, error) {
	var out HelperHandoffListResponse
	err := c.DoJSON(ctx, http.MethodGet, fmt.Sprintf("/v0/tenants/%s/agents/%s/handoffs", url.PathEscape(tenantID), url.PathEscape(agentID)), nil, &out)
	return out, err
}

func (c *Client) CommitHelperHandoff(ctx context.Context, tenantID, agentID string, req HelperHandoffCommitRequest, idempotencyKey string) (HelperHandoffCommitResponse, error) {
	var out HelperHandoffCommitResponse
	err := c.DoJSONWithHeaders(
		ctx,
		http.MethodPost,
		fmt.Sprintf("/v0/tenants/%s/agents/%s/handoffs", url.PathEscape(tenantID), url.PathEscape(agentID)),
		req,
		resolveIdempotencyHeaders(idempotencyKey),
		&out,
	)
	return out, err
}

func (c *Client) PlanHelperIntake(ctx context.Context, tenantID string, req HelperIntakePlanRequest) (HelperIntakePlanResponse, error) {
	var out HelperIntakePlanResponse
	err := c.DoJSON(ctx, http.MethodPost, fmt.Sprintf("/v0/tenants/%s/helpers/intake-plan", url.PathEscape(tenantID)), req, &out)
	return out, err
}

func (c *Client) CreateOrReuseHelperFromConversation(ctx context.Context, tenantID string, req HelperFromConversationRequest, idempotencyKey string) (HelperFromConversationResponse, error) {
	var out HelperFromConversationResponse
	err := c.DoJSONWithHeaders(
		ctx,
		http.MethodPost,
		fmt.Sprintf("/v0/tenants/%s/helpers/from-conversation", url.PathEscape(tenantID)),
		req,
		resolveIdempotencyHeaders(idempotencyKey),
		&out,
	)
	return out, err
}

// IsHelperEndpointNotSupported reports whether err indicates an older TeamHub or
// Companion Gateway that does not yet expose the v1 Helper routes, as opposed to
// an authoritative resource-not-found or domain rejection.
func IsHelperEndpointNotSupported(err error) bool {
	if err == nil {
		return false
	}
	var apiErr *APIError
	if !errors.As(err, &apiErr) {
		return false
	}
	code := strings.ToUpper(strings.TrimSpace(apiErr.Code))
	switch code {
	case "AGENT_NOT_FOUND", "WORK_ITEM_NOT_FOUND", "KNOWLEDGE_SOURCE_NOT_FOUND", "AGENT_SPONSOR_REQUIRED", "AGENT_ARCHIVED":
		return false
	}
	if apiErr.StatusCode == http.StatusMethodNotAllowed || apiErr.StatusCode == http.StatusNotImplemented {
		return true
	}
	if apiErr.StatusCode == http.StatusNotFound {
		if code == "" || code == "ROUTE_NOT_FOUND" || code == "NOT_ALLOWLISTED" {
			return true
		}
		if code == "NOT_FOUND" && strings.Contains(strings.ToLower(apiErr.Message), "route not found") {
			return true
		}
	}
	return false
}
