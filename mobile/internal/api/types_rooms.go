package api

import (
	"bytes"
	"encoding/json"
	"strings"
	"time"
)

// LatestMessageSummary is embedded in RoomListItem.
type LatestMessageSummary struct {
	ID          string    `json:"id"`
	RoomSeq     int64     `json:"room_seq,omitempty"`
	RawMessage  string    `json:"raw_message"`
	MessageKind string    `json:"message_kind,omitempty"`
	Author      ActorRef  `json:"author"`
	CreatedAt   time.Time `json:"created_at"`
}

// Room represents a Room detail record from GET/POST/PATCH /v0/rooms/:roomId.
type Room struct {
	ID                 string     `json:"id"`
	TenantID           string     `json:"tenant_id"`
	Kind               string     `json:"kind"` // "group" | "direct" | "thread" | "work"
	Name               string     `json:"name"`
	Description        *string    `json:"description,omitempty"`
	CreatedBy          ActorRef   `json:"created_by"`
	DirectPeer         *ActorRef  `json:"direct_peer,omitempty"`
	DirectPeerActive   *bool      `json:"direct_peer_active,omitempty"`
	DirectPeerArchived *bool      `json:"direct_peer_archived,omitempty"`
	ParentRoomID       *string    `json:"parent_room_id,omitempty"`
	RootMessageID      *string    `json:"root_message_id,omitempty"`
	SideChatOfRoomID   *string    `json:"side_chat_of_room_id,omitempty"`
	Participation      *string    `json:"participation,omitempty"`
	SnapshotRoomSeq    *int64     `json:"snapshot_room_seq,omitempty"`
	ArchivedAt         *time.Time `json:"archived_at,omitempty"`
	CreatedAt          time.Time  `json:"created_at"`
	UpdatedAt          time.Time  `json:"updated_at"`
}

// RoomListItem is returned by GET /v0/tenants/:tenantId/rooms.
type RoomListItem struct {
	ID                 string                `json:"id"`
	TenantID           string                `json:"tenant_id"`
	Kind               string                `json:"kind"`
	Name               string                `json:"name"`
	Description        *string               `json:"description,omitempty"`
	CreatedBy          ActorRef              `json:"created_by"`
	DirectPeer         *ActorRef             `json:"direct_peer,omitempty"`
	DirectPeerActive   *bool                 `json:"direct_peer_active,omitempty"`
	DirectPeerArchived *bool                 `json:"direct_peer_archived,omitempty"`
	ParentRoomID       *string               `json:"parent_room_id,omitempty"`
	RootMessageID      *string               `json:"root_message_id,omitempty"`
	SideChatOfRoomID   *string               `json:"side_chat_of_room_id,omitempty"`
	Participation      *string               `json:"participation,omitempty"`
	MemberPreview      []ActorRef            `json:"member_preview,omitempty"`
	LatestMessage      *LatestMessageSummary `json:"latest_message,omitempty"`
	LatestRoomSeq      int64                 `json:"latest_room_seq"`
	ReadThroughRoomSeq int64                 `json:"read_through_room_seq"`
	UnreadMessageCount int64                 `json:"unread_message_count"`
	UnreadMentionCount int64                 `json:"unread_mention_count"`
	PinnedAt           *time.Time            `json:"pinned_at,omitempty"`
	ArchivedAt         *time.Time            `json:"archived_at,omitempty"`
	CreatedAt          time.Time             `json:"created_at"`
	UpdatedAt          time.Time             `json:"updated_at"`
}

// IsArchivableRoom reports whether a Room supports PUT /v0/rooms/:roomId/archive.
// Matches TeamHub's backend rules: group Rooms ("room", or legacy fixture alias
// "group") and inactive Direct Rooms (direct_peer_active == false) are archivable;
// active Direct Rooms, active Side Chats, and Threads are not.
func IsArchivableRoom(kind string, directPeerActive *bool) bool {
	switch kind {
	case "room", "group":
		return true
	case "direct":
		return directPeerActive != nil && !*directPeerActive
	default:
		return false
	}
}

// RoomListPage wraps GET /v0/tenants/:tenantId/rooms.
type RoomListPage struct {
	Items []RoomListItem `json:"items"`
	Page  PageMeta       `json:"page"`
}

// RoomMember represents a Room member row.
type RoomMember struct {
	RoomID    string    `json:"room_id"`
	Actor     ActorRef  `json:"actor"`
	AddedBy   ActorRef  `json:"added_by"`
	Role      string    `json:"role"`
	JoinedAt  time.Time `json:"joined_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

// RoomMemberPage wraps GET /v0/rooms/:roomId/members.
type RoomMemberPage struct {
	Items           []RoomMember `json:"items"`
	Page            PageMeta     `json:"page"`
	SnapshotRoomSeq *int64       `json:"snapshot_room_seq,omitempty"`
}

// MessageAttachment references an immutable Document Version attached to a Message.
type MessageAttachment struct {
	DocumentID        string     `json:"document_id"`
	DocumentVersionID string     `json:"document_version_id"`
	Filename          string     `json:"filename"`
	MediaType         string     `json:"media_type"`
	SizeBytes         int64      `json:"size_bytes"`
	SHA256            string     `json:"sha256,omitempty"`
	Available         bool       `json:"available"`
	CreatedAt         *time.Time `json:"created_at,omitempty"`
}

// MessageSegment is one structured text, mention, or inline html_fragment segment of a Message.
type MessageSegment struct {
	Type       string    `json:"type"`
	Content    string    `json:"content"`
	HTML       string    `json:"html,omitempty"`
	Actor      *ActorRef `json:"actor,omitempty"`
	TargetType string    `json:"target_type,omitempty"`
	Target     string    `json:"target,omitempty"`
}

// MessageReaction represents grouped emoji reactions on a Message.
type MessageReaction struct {
	ReactionID string   `json:"reaction_id"`
	ActorIDs   []string `json:"actor_ids"`
}

// Count returns the number of actors who applied this reaction.
func (r MessageReaction) Count() int {
	return len(r.ActorIDs)
}

// ReactedBy reports whether actorID is present in ActorIDs.
func (r MessageReaction) ReactedBy(actorID string) bool {
	if actorID == "" {
		return false
	}
	for _, id := range r.ActorIDs {
		if id == actorID {
			return true
		}
	}
	return false
}

// DisplayEmoji returns a user-friendly emoji glyph for common @emoji-mart IDs.
func (r MessageReaction) DisplayEmoji() string {
	switch r.ReactionID {
	case "+1", "thumbsup", "thumbs_up":
		return "\U0001f44d"
	case "heart":
		return "\u2764\ufe0f"
	case "eyes":
		return "\U0001f440"
	case "tada":
		return "\U0001f389"
	case "white_check_mark", "check":
		return "\u2705"
	case "fire":
		return "\U0001f525"
	case "rocket":
		return "\U0001f680"
	default:
		return r.ReactionID
	}
}

// MessageThreadSummary summarizes a message's attached Thread room.
type MessageThreadSummary struct {
	ThreadRoomID  string     `json:"thread_room_id"`
	ReplyCount    int64      `json:"reply_count"`
	LatestReplyAt *time.Time `json:"latest_reply_at,omitempty"`
}

// MessageContextPreview represents a referenced quoted/reply message preview returned by TeamHub.
type MessageContextPreview struct {
	MessageID  string   `json:"message_id"`
	RawMessage string   `json:"raw_message,omitempty"`
	Author     ActorRef `json:"author,omitempty"`
}

// Message represents a single Room Message.
type Message struct {
	ID                   string                        `json:"id"`
	TenantID             string                        `json:"tenant_id"`
	RoomID               string                        `json:"room_id"`
	RoomSeq              *int64                        `json:"room_seq,omitempty"`
	Author               ActorRef                      `json:"author"`
	MessageKind          string                        `json:"message_kind"`
	RawMessage           string                        `json:"raw_message"`
	Segments             []MessageSegment              `json:"segments"`
	Attachments          []MessageAttachment           `json:"attachments"`
	ContextMessages      []MessageContextPreview       `json:"context_messages,omitempty"`
	Card                 *DecisionRequestedMessageCard `json:"card,omitempty"`
	CardTitle            *string                       `json:"card_title,omitempty"`
	CardKind             *string                       `json:"card_kind,omitempty"`
	CardContextMessageID *string                       `json:"card_context_message_id,omitempty"`
	Notice               json.RawMessage               `json:"notice,omitempty"`
	Reactions            []MessageReaction             `json:"reactions,omitempty"`
	ReplyToMessageID     *string                       `json:"reply_to_message_id,omitempty"`
	TargetComputerID     string                        `json:"target_computer_id,omitempty"`
	RoutineName          *string                       `json:"routine_name,omitempty"`
	Thread               *MessageThreadSummary         `json:"thread,omitempty"`
	Hidden               bool                          `json:"hidden,omitempty"`
	Withdrawn            bool                          `json:"withdrawn,omitempty"`
	Deleted              bool                          `json:"deleted,omitempty"`
	HiddenAt             *time.Time                    `json:"hidden_at,omitempty"`
	WithdrawnAt          *time.Time                    `json:"withdrawn_at,omitempty"`
	DeletedAt            *time.Time                    `json:"deleted_at,omitempty"`
	CreatedAt            time.Time                     `json:"created_at"`
}

// IsRetracted reports whether the message was hidden, withdrawn, or deleted.
func (m Message) IsRetracted() bool {
	if m.Hidden || m.Withdrawn || m.Deleted || m.HiddenAt != nil || m.WithdrawnAt != nil || m.DeletedAt != nil {
		return true
	}
	switch strings.ToLower(strings.TrimSpace(m.MessageKind)) {
	case "hidden", "withdrawn", "deleted":
		return true
	default:
		return false
	}
}

// MessagePage wraps GET /v0/rooms/:roomId/messages.
type MessagePage struct {
	Items           []Message `json:"items"`
	Page            PageMeta  `json:"page"`
	SnapshotRoomSeq int64     `json:"snapshot_room_seq"`
}

// CreateMessageRequest posts a message to POST /v0/rooms/:roomId/messages.
type CreateMessageRequest struct {
	RawMessage          string           `json:"raw_message"`
	Segments            []MessageSegment `json:"segments"`
	ContextMessageIDs   []string         `json:"context_message_ids,omitempty"`
	AttachmentUploadIDs []string         `json:"attachment_upload_ids,omitempty"`
	TargetComputerID    string           `json:"target_computer_id,omitempty"`
}

// RoomEventEnvelope is the canonical SSE room.event and /v0/rooms/:roomId/events envelope.
type RoomEventEnvelope struct {
	EventID    string          `json:"event_id"`
	TenantID   string          `json:"tenant_id"`
	RoomID     string          `json:"room_id"`
	RoomSeq    int64           `json:"room_seq"`
	EventType  string          `json:"event_type"`
	ResourceID string          `json:"resource_id,omitempty"`
	OccurredAt time.Time       `json:"occurred_at"`
	Actor      *ActorRef       `json:"actor,omitempty"`
	Payload    json.RawMessage `json:"payload"`
}

// RoomEventPage wraps GET /v0/rooms/:roomId/events.
type RoomEventPage struct {
	Items         []RoomEventEnvelope `json:"items"`
	HasMore       bool                `json:"has_more"`
	LatestRoomSeq int64               `json:"latest_room_seq"`
}

// RoomRunStatusAgentRef identifies the agent running inside a RoomRunStatus.
type RoomRunStatusAgentRef struct {
	ID          string `json:"id"`
	DisplayName string `json:"display_name"`
}

// RoomRunStatus represents an active/completed/aborted Agent Run in a Room.
type RoomRunStatus struct {
	RunID                     string                        `json:"run_id"`
	RoomID                    string                        `json:"room_id"`
	Agent                     RoomRunStatusAgentRef         `json:"agent"`
	Status                    string                        `json:"status"` // "active" | "completed" | "aborted"
	Queued                    *bool                         `json:"queued,omitempty"`
	VisibilityKind            *string                       `json:"visibility_kind,omitempty"`
	QueueAhead                *int32                        `json:"queue_ahead,omitempty"`
	VisibilityTitle           *string                       `json:"visibility_title,omitempty"`
	EventOrdinal              int64                         `json:"event_ordinal"`
	Replied                   bool                          `json:"replied"`
	StopReason                *string                       `json:"stop_reason,omitempty"`
	AttemptCount              *int32                        `json:"attempt_count,omitempty"`
	FinishedAt                *time.Time                    `json:"finished_at,omitempty"`
	Failure                   *AgentRuntimeExecutionFailure `json:"failure,omitempty"`
	Usage                     *RoomRunUsageSummary          `json:"usage,omitempty"`
	RecoveryOrigin            *string                       `json:"recovery_origin,omitempty"`
	ResumedFromRunID          *string                       `json:"resumed_from_run_id,omitempty"`
	ResumeAvailable           *bool                         `json:"resume_available,omitempty"`
	RecoverySuppressionReason *string                       `json:"recovery_suppression_reason,omitempty"`
	RecoveryInterruptedCause  *string                       `json:"recovery_interrupted_cause,omitempty"`
	RecoveryAttemptNumber     *int32                        `json:"recovery_attempt_number,omitempty"`
	RecoveryMaxAttempts       *int32                        `json:"recovery_max_attempts,omitempty"`
	CreatedAt                 time.Time                     `json:"created_at"`
	UpdatedAt                 time.Time                     `json:"updated_at"`
}

// RoomRunCancelResult mirrors POST /v0/rooms/:roomId/runs/:runId/cancel.
type RoomRunCancelResult struct {
	RunID        string   `json:"run_id"`
	Status       string   `json:"status"` // "cancel_requested" | "canceled" | "already_terminal"
	AgentActorID string   `json:"agent_actor_id,omitempty"`
	MessageIDs   []string `json:"message_ids,omitempty"`
}

// RoomRunResumeResult mirrors POST /v1/rooms/:roomId/runs/:runId/resume.
type RoomRunResumeResult struct {
	SourceRunID    string  `json:"source_run_id"`
	Status         string  `json:"status"`
	ResumedRunID   *string `json:"resumed_run_id,omitempty"`
	AgentActorID   *string `json:"agent_actor_id,omitempty"`
	RecoveryOrigin *string `json:"recovery_origin,omitempty"`
}

// RoomRunStatusList wraps GET /v0/rooms/:roomId/run-statuses.
type RoomRunStatusList struct {
	Items []RoomRunStatus `json:"items"`
}

// ParseRunStatusEvent decodes an agent_run.status_changed room event payload.
// It supports TeamHub's canonical nested envelope `{"kind":"agent_run.status_changed","run":{...}}`
// as well as legacy flat payloads `{"run_id":"...", ...}` for backward compatibility.
func ParseRunStatusEvent(ev RoomEventEnvelope) (RoomRunStatus, bool) {
	if len(ev.Payload) == 0 {
		return RoomRunStatus{}, false
	}
	var env struct {
		Kind string         `json:"kind"`
		Run  *RoomRunStatus `json:"run"`
	}
	var parsed RoomRunStatus
	if err := json.Unmarshal(ev.Payload, &env); err == nil && env.Run != nil && strings.TrimSpace(env.Run.RunID) != "" {
		parsed = *env.Run
	} else {
		if err := json.Unmarshal(ev.Payload, &parsed); err != nil || strings.TrimSpace(parsed.RunID) == "" {
			return RoomRunStatus{}, false
		}
	}
	parsed.RunID = strings.TrimSpace(parsed.RunID)
	parsed.RoomID = strings.TrimSpace(parsed.RoomID)
	if parsed.RoomID == "" {
		parsed.RoomID = strings.TrimSpace(ev.RoomID)
	}
	if parsed.Agent.ID == "" && parsed.Agent.DisplayName == "" && ev.Actor != nil {
		parsed.Agent = RoomRunStatusAgentRef{
			ID:          ev.Actor.ID,
			DisplayName: ev.Actor.DisplayName,
		}
	}
	if parsed.CreatedAt.IsZero() {
		parsed.CreatedAt = ev.OccurredAt
	}
	if parsed.UpdatedAt.IsZero() {
		parsed.UpdatedAt = ev.OccurredAt
	}
	return parsed, true
}

// RoomBackgroundTask represents a delegated background task running in a Room.
type RoomBackgroundTask struct {
	ID          string    `json:"id"`
	Title       string    `json:"title"`
	Requirement string    `json:"requirement"`
	CreatedAt   time.Time `json:"created_at"`
}

// RoomBackgroundTaskList wraps GET /v0/rooms/:roomId/background-tasks.
type RoomBackgroundTaskList struct {
	Items []RoomBackgroundTask `json:"items"`
}

// RuntimePresentationEvent is a single persisted runtime presentation event record
// returned by GET /v0/rooms/:roomId/runs/:runId/runtime-presentation-events.
type RuntimePresentationEvent struct {
	EventOrdinal int64           `json:"event_ordinal,omitempty"`
	SegmentID    string          `json:"segment_id,omitempty"`
	MessageID    *string         `json:"message_id,omitempty"`
	Event        json.RawMessage `json:"event,omitempty"`
	Ordinal      int64           `json:"ordinal,omitempty"`
	Kind         string          `json:"kind,omitempty"`
	EventType    string          `json:"event_type,omitempty"`
	Type         string          `json:"type,omitempty"`
	Status       string          `json:"status,omitempty"`
	Title        string          `json:"title,omitempty"`
	Tool         string          `json:"tool,omitempty"`
	Summary      string          `json:"summary,omitempty"`
	OccurredAt   *time.Time      `json:"occurred_at,omitempty"`
	Raw          json.RawMessage `json:"-"`
}

// EffectiveOrdinal returns whichever ordinal field the server populated.
func (e RuntimePresentationEvent) EffectiveOrdinal() int64 {
	if e.EventOrdinal > 0 {
		return e.EventOrdinal
	}
	return e.Ordinal
}

// RuntimePresentationEventPage wraps GET /v0/rooms/:roomId/runs/:runId/runtime-presentation-events.
type RuntimePresentationEventPage struct {
	Items                   []json.RawMessage `json:"items"`
	PublishedThroughOrdinal int64             `json:"published_through_ordinal"`
	HasMore                 bool              `json:"has_more,omitempty"`
}

// RuntimePresentationRun summarizes one runtime presentation run.
type RuntimePresentationRun struct {
	RunID                   string          `json:"run_id"`
	Status                  string          `json:"status,omitempty"`
	PublishedThroughOrdinal int64           `json:"published_through_ordinal,omitempty"`
	Agent                   *ActorRef       `json:"agent,omitempty"`
	Raw                     json.RawMessage `json:"-"`
}

// RuntimePresentationRunList wraps GET /v0/rooms/:roomId/runtime-presentation-runs.
type RuntimePresentationRunList struct {
	Items []RuntimePresentationRun `json:"items"`
}

// MessageCardActorRef identifies the requester on a decision card.
type MessageCardActorRef struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"`
	DisplayName string `json:"display_name"`
}

// DecisionAnswerValue represents an answer to one question in a Question card.
// TeamHub's OpenAPI contract encodes radio answers as a JSON string and
// checkbox answers as a JSON array of strings (oneOf: [string, array<string>]).
type DecisionAnswerValue struct {
	Selected []string `json:"selected,omitempty"`
	Text     *string  `json:"text,omitempty"`
	Multi    bool     `json:"-"`
}

// MarshalJSON encodes radio answers as a JSON string and checkbox answers as a
// deduplicated JSON array of strings, matching TeamHub's DecisionAnswerValue schema.
func (v DecisionAnswerValue) MarshalJSON() ([]byte, error) {
	if v.Multi || len(v.Selected) > 1 {
		seen := make(map[string]struct{}, len(v.Selected)+1)
		out := make([]string, 0, len(v.Selected)+1)
		for _, item := range v.Selected {
			trimmed := strings.TrimSpace(item)
			if trimmed == "" {
				continue
			}
			if _, ok := seen[trimmed]; !ok {
				seen[trimmed] = struct{}{}
				out = append(out, trimmed)
			}
		}
		if v.Text != nil {
			if trimmed := strings.TrimSpace(*v.Text); trimmed != "" {
				if _, ok := seen[trimmed]; !ok {
					out = append(out, trimmed)
				}
			}
		}
		return json.Marshal(out)
	}
	if len(v.Selected) == 1 {
		if trimmed := strings.TrimSpace(v.Selected[0]); trimmed != "" {
			return json.Marshal(trimmed)
		}
	}
	if v.Text != nil {
		if trimmed := strings.TrimSpace(*v.Text); trimmed != "" {
			return json.Marshal(trimmed)
		}
	}
	return json.Marshal("")
}

// UnmarshalJSON accepts TeamHub's string or string-array wire format as well as
// legacy cached {selected, text} objects.
func (v *DecisionAnswerValue) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		*v = DecisionAnswerValue{}
		return nil
	}
	switch trimmed[0] {
	case '"':
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return err
		}
		*v = DecisionAnswerValue{Selected: []string{s}, Multi: false}
		return nil
	case '[':
		var list []string
		if err := json.Unmarshal(trimmed, &list); err != nil {
			return err
		}
		*v = DecisionAnswerValue{Selected: list, Multi: true}
		return nil
	default:
		var legacy struct {
			Selected []string `json:"selected,omitempty"`
			Text     *string  `json:"text,omitempty"`
		}
		if err := json.Unmarshal(trimmed, &legacy); err != nil {
			return err
		}
		*v = DecisionAnswerValue{
			Selected: legacy.Selected,
			Text:     legacy.Text,
			Multi:    len(legacy.Selected) > 1,
		}
		return nil
	}
}

// DecisionAnswer records the human's decision on a card.
type DecisionAnswer struct {
	Decision            string                         `json:"decision"`
	Comment             *string                        `json:"comment,omitempty"`
	ConnectionID        *string                        `json:"connection_id,omitempty"`
	Remember            bool                           `json:"remember,omitempty"`
	ApprovalScope       string                         `json:"approval_scope,omitempty"`
	Backend             *string                        `json:"backend,omitempty"`
	Answers             map[string]DecisionAnswerValue `json:"answers,omitempty"`
	AttachmentUploadIDs []string                       `json:"attachment_upload_ids,omitempty"`
	Links               []string                       `json:"links,omitempty"`
}

// DecisionRequest is sent to POST /v0/decisions/:decisionId.
type DecisionRequest struct {
	ExpectedPayloadDigest string                         `json:"expected_payload_digest,omitempty"`
	EditedBody            *string                        `json:"edited_body,omitempty"`
	Decision              string                         `json:"decision"`
	ExpectedVersion       int64                          `json:"expected_version"`
	Comment               *string                        `json:"comment,omitempty"`
	ConnectionID          *string                        `json:"connection_id,omitempty"`
	Remember              bool                           `json:"remember,omitempty"`
	ApprovalScope         string                         `json:"approval_scope,omitempty"`
	Answers               map[string]DecisionAnswerValue `json:"answers,omitempty"`
	AttachmentUploadIDs   []string                       `json:"attachment_upload_ids,omitempty"`
	Links                 []string                       `json:"links,omitempty"`
}

// DecisionRequestedMessageCard represents any of the 14 interactive Linger decision card kinds.
type DecisionRequestedMessageCard struct {
	PayloadDigest         string               `json:"payload_digest,omitempty"`
	CardType              string               `json:"card_type"`
	DecisionID            string               `json:"decision_id"`
	Kind                  string               `json:"kind"`
	Status                string               `json:"status"`
	Title                 string               `json:"title"`
	Intent                string               `json:"intent"`
	Version               int64                `json:"version"`
	Requester             MessageCardActorRef  `json:"requester"`
	DecisionOwner         MessageCardActorRef  `json:"decision_owner"`
	DecidedBy             *MessageCardActorRef `json:"decided_by,omitempty"`
	DecidedAt             *time.Time           `json:"decided_at,omitempty"`
	ExpiresAt             *time.Time           `json:"expires_at,omitempty"`
	Outcome               *string              `json:"outcome,omitempty"`
	Answer                *DecisionAnswer      `json:"answer,omitempty"`
	AgentChange           json.RawMessage      `json:"agent_change,omitempty"`
	BrowserConnection     json.RawMessage      `json:"browser_connection,omitempty"`
	CliActionConfirmation json.RawMessage      `json:"cli_action_confirmation,omitempty"`
	ComputerPermission    json.RawMessage      `json:"computer_permission,omitempty"`
	ConnectionAuth        json.RawMessage      `json:"connection_auth,omitempty"`
	ConnectorWrite        json.RawMessage      `json:"connector_write,omitempty"`
	ExternalAccessRequest json.RawMessage      `json:"external_access_request,omitempty"`
	ProfileSetup          json.RawMessage      `json:"profile_setup,omitempty"`
	ProviderKey           json.RawMessage      `json:"provider_key,omitempty"`
	Question              json.RawMessage      `json:"question,omitempty"`
	RoomCreation          json.RawMessage      `json:"room_creation,omitempty"`
	RuntimePermission     json.RawMessage      `json:"runtime_permission,omitempty"`
	SearchKey             json.RawMessage      `json:"search_key,omitempty"`
}

const (
	// TenantRunningTaskStatusRunning marks an actively executing background Task.
	TenantRunningTaskStatusRunning = "running"
	// TenantRunningTaskStatusWaitingForApproval marks a background Task paused awaiting Human approval.
	TenantRunningTaskStatusWaitingForApproval = "waiting_for_approval"
)

// TenantRunningTask represents a non-quiet background Task currently running
// (or waiting for approval) for a visible Room in GET /v0/tenants/:tenantId/room-activity.
type TenantRunningTask struct {
	TaskID          string    `json:"task_id"`
	Title           string    `json:"title"`
	OriginRoomID    string    `json:"origin_room_id"`
	AssigneeAgentID string    `json:"assignee_agent_id"`
	AssigneeName    string    `json:"assignee_name,omitempty"`
	AssigneeRoomID  string    `json:"assignee_room_id,omitempty"`
	StartedAt       time.Time `json:"started_at"`
	LatestSummary   string    `json:"latest_summary,omitempty"`
	WorkItemID      string    `json:"work_item_id"`
	Status          string    `json:"status"`
}

// IsWaitingForApproval reports whether the running background Task is paused waiting for approval.
func (t TenantRunningTask) IsWaitingForApproval() bool {
	return strings.TrimSpace(t.Status) == TenantRunningTaskStatusWaitingForApproval
}

// TenantRoomActivity wraps GET /v0/tenants/:tenantId/room-activity.
type TenantRoomActivity struct {
	RunningRoomIDs []string            `json:"running_room_ids"`
	FailedRoomIDs  []string            `json:"failed_room_ids"`
	RunningTasks   []TenantRunningTask `json:"running_tasks,omitempty"`
}

// RoomSidebarCustomSection represents one user-defined collapsible Room group
// on TeamHub's /v0/tenants/:tenantId/sidebar-organization wire contract.
type RoomSidebarCustomSection struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	RoomIDs []string `json:"room_ids"`
}

// RoomSidebarOrganization represents the tenant+account sidebar Room sorting,
// manual order, custom sections, and collapsed state payload.
type RoomSidebarOrganization struct {
	SortMode          string                     `json:"sort_mode"`
	PinnedOrder       []string                   `json:"pinned_order"`
	ManualOrder       []string                   `json:"manual_order"`
	CustomSections    []RoomSidebarCustomSection `json:"custom_sections"`
	CollapsedSections map[string]bool            `json:"collapsed_sections"`
}

// RoomSidebarOrganizationState wraps GET and PUT /v0/tenants/:tenantId/sidebar-organization.
// UpdatedAt is an RFC 3339 timestamp once persisted, or empty before first save.
type RoomSidebarOrganizationState struct {
	Organization RoomSidebarOrganization `json:"organization"`
	UpdatedAt    string                  `json:"updated_at,omitempty"`
}

// UpdateRoomSidebarOrganizationRequest is sent to PUT /v0/tenants/:tenantId/sidebar-organization.
type UpdateRoomSidebarOrganizationRequest struct {
	Organization RoomSidebarOrganization `json:"organization"`
}
