package api

import (
	"bytes"
	"encoding/json"
	"sort"
	"strings"
	"time"
)

// --- Typed Views for All 14 TeamHub Decision Cards ---

type RuntimePermissionPage struct {
	URL        string  `json:"url"`
	Title      *string `json:"title,omitempty"`
	TargetName *string `json:"target_name,omitempty"`
	TargetRole *string `json:"target_role,omitempty"`
}

type RuntimePermissionScreenshot struct {
	URL    string `json:"url"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
}

type RuntimePermissionScript struct {
	Path   string  `json:"path"`
	Body   string  `json:"body"`
	SHA256 *string `json:"sha256,omitempty"`
}

type RuntimePermissionComputerApp struct {
	BundleID    string `json:"bundle_id"`
	AppName     string `json:"app_name"`
	ComputerID  string `json:"computer_id,omitempty"`
	CanRemember bool   `json:"can_remember"`
}

type RuntimePermissionDecisionView struct {
	Kind        string                        `json:"kind"` // "code" | "gui"
	Tool        string                        `json:"tool"`
	Title       string                        `json:"title"`
	Rationale   string                        `json:"rationale"`
	Input       string                        `json:"input"`
	Patch       *string                       `json:"patch,omitempty"`
	Page        *RuntimePermissionPage        `json:"page,omitempty"`
	Screenshot  *RuntimePermissionScreenshot  `json:"screenshot,omitempty"`
	Script      *RuntimePermissionScript      `json:"script,omitempty"`
	ComputerApp *RuntimePermissionComputerApp `json:"computer_app,omitempty"`
}

type ConnectorConfirmationField struct {
	Label string `json:"label"`
	Value string `json:"value"`
}

type ConnectorConfirmationMessage struct {
	Format      string   `json:"format"`
	To          []string `json:"to,omitempty"`
	Cc          []string `json:"cc,omitempty"`
	Bcc         []string `json:"bcc,omitempty"`
	Subject     *string  `json:"subject,omitempty"`
	Destination *string  `json:"destination,omitempty"`
	Body        string   `json:"body"`
	Attachments []string `json:"attachments,omitempty"`
}

type ConnectorWriteDecisionView struct {
	Kind        string                        `json:"kind"` // "message" | "change"
	App         string                        `json:"app"`
	Account     string                        `json:"account"`
	Tool        string                        `json:"tool"`
	Title       string                        `json:"title"`
	Input       string                        `json:"input"`
	CanRemember bool                          `json:"can_remember,omitempty"`
	Fields      []ConnectorConfirmationField  `json:"fields,omitempty"`
	Message     *ConnectorConfirmationMessage `json:"message,omitempty"`
}

type DecisionQuestionOption struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

type DecisionQuestion struct {
	ID      string                   `json:"id"`
	Prompt  string                   `json:"prompt"`
	Input   string                   `json:"input"` // "single_select" | "multi_select" | "text" (or radio/checkbox)
	Options []DecisionQuestionOption `json:"options"`
}

type QuestionDecisionView struct {
	Questions []DecisionQuestion `json:"questions"`
}

type AgentChangeConfirmationChange struct {
	Field  string  `json:"field"`
	Before *string `json:"before,omitempty"`
	After  string  `json:"after"`
}

type AgentChangeDecisionView struct {
	Action        string                          `json:"action"` // "create" | "update"
	AgentName     string                          `json:"agent_name"`
	TargetActorID *string                         `json:"target_actor_id,omitempty"`
	Changes       []AgentChangeConfirmationChange `json:"changes"`
}

type RoomCreationDecisionView struct {
	Name                   string           `json:"name"`
	Description            *string          `json:"description,omitempty"`
	MemberIDs              []string         `json:"member_ids"`
	OriginRoomID           string           `json:"origin_room_id"`
	CreatedRoomID          *string          `json:"created_room_id,omitempty"`
	InitialMessageSegments []MessageSegment `json:"initial_message_segments"`
}

type ConnectionAuthDecisionView struct {
	AppKey       string  `json:"app_key"`
	Account      *string `json:"account,omitempty"`
	ConnectionID *string `json:"connection_id,omitempty"`
}

type ProviderKeyDecisionView struct {
	AppKey *string `json:"app_key,omitempty"`
}

type SearchKeyDecisionView struct {
	Backend string `json:"backend"`
	Origin  string `json:"origin"`
	Reason  string `json:"reason"`
}

type BrowserConnectionDecisionView struct {
	ComputerID string `json:"computer_id"`
}

type ComputerPermissionDecisionView struct {
	ComputerID  string   `json:"computer_id"`
	Subject     string   `json:"subject"`
	Permissions []string `json:"permissions"`
	Reason      *string  `json:"reason,omitempty"`
}

type ProfileSetupDecisionView struct {
	Apps     []string `json:"apps,omitempty"`
	MoreApps []string `json:"more_apps,omitempty"`
}

// ExternalAccessRequestDecisionView describes an unauthorized external asker
// from Slack, GitHub, or Linear awaiting Sponsor approval to trigger an Agent.
type ExternalAccessRequestDecisionView struct {
	Prompt              string `json:"prompt"`
	AgentActorID        string `json:"agent_actor_id"`
	AgentDisplayName    string `json:"agent_display_name"`
	Provider            string `json:"provider"`
	WorkspaceID         string `json:"workspace_id"`
	WorkspaceName       string `json:"workspace_name,omitempty"`
	ExternalUserID      string `json:"external_user_id"`
	ExternalDisplayName string `json:"external_display_name"`
	ChannelID           string `json:"channel_id,omitempty"`
	ThreadID            string `json:"thread_id,omitempty"`
	ExternalURL         string `json:"external_url,omitempty"`
	MessagePreview      string `json:"message_preview,omitempty"`
}

// CliActionDiffItem displays one server-computed before/after field transition
// on a Tier C cli_action_confirmation decision card.
type CliActionDiffItem struct {
	Field  string `json:"field"`
	Before string `json:"before,omitempty"`
	After  string `json:"after,omitempty"`
}

// CliActionRiskFlags captures optional server-frozen risk flags on a Tier C
// cli_action_confirmation card. The canonical wire representation is a JSON
// string array (e.g. ["security_downgrade", "irreversible"]); object encoding
// (e.g. {"security_downgrade": true}) is also accepted defensively.
type CliActionRiskFlags struct {
	SecurityDowngrade bool     `json:"security_downgrade,omitempty"`
	Irreversible      bool     `json:"irreversible,omitempty"`
	Extra             []string `json:"-"`
}

// HasAny reports whether any known or extra risk flag is set.
func (f CliActionRiskFlags) HasAny() bool {
	return f.SecurityDowngrade || f.Irreversible || len(f.Extra) > 0
}

// MarshalJSON encodes risk flags using the canonical string-array format.
func (f CliActionRiskFlags) MarshalJSON() ([]byte, error) {
	out := make([]string, 0, 2+len(f.Extra))
	if f.SecurityDowngrade {
		out = append(out, "security_downgrade")
	}
	if f.Irreversible {
		out = append(out, "irreversible")
	}
	for _, extra := range f.Extra {
		if norm := strings.ToLower(strings.TrimSpace(extra)); norm != "" && norm != "security_downgrade" && norm != "irreversible" {
			out = append(out, norm)
		}
	}
	return json.Marshal(out)
}

// UnmarshalJSON parses the canonical JSON string array format and defensively
// supports boolean-object encoding as well as null/empty values.
func (f *CliActionRiskFlags) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		*f = CliActionRiskFlags{}
		return nil
	}
	var parsed CliActionRiskFlags
	seenExtra := map[string]struct{}{}
	addFlag := func(raw string) {
		norm := strings.ToLower(strings.TrimSpace(raw))
		switch norm {
		case "":
			return
		case "security_downgrade":
			parsed.SecurityDowngrade = true
		case "irreversible":
			parsed.Irreversible = true
		default:
			if _, ok := seenExtra[norm]; !ok {
				seenExtra[norm] = struct{}{}
				parsed.Extra = append(parsed.Extra, norm)
			}
		}
	}
	switch trimmed[0] {
	case '[':
		var list []string
		if err := json.Unmarshal(trimmed, &list); err != nil {
			return err
		}
		for _, item := range list {
			addFlag(item)
		}
	case '{':
		var obj map[string]bool
		if err := json.Unmarshal(trimmed, &obj); err != nil {
			return err
		}
		keys := make([]string, 0, len(obj))
		for k, enabled := range obj {
			if enabled {
				keys = append(keys, k)
			}
		}
		sort.Strings(keys)
		for _, k := range keys {
			addFlag(k)
		}
	default:
		// Ignore unexpected forward scalar types instead of failing the whole card decode.
		*f = CliActionRiskFlags{}
		return nil
	}
	*f = parsed
	return nil
}

// CliActionConfirmationDecisionView is the server-frozen Sponsor-facing view
// serialized onto a Tier C cli_action_confirmation decision card.
type CliActionConfirmationDecisionView struct {
	ActionCode     string              `json:"action_code"`
	Domain         string              `json:"domain"`
	RiskLevel      string              `json:"risk_level"` // "high" | "critical"
	FrozenDiff     []CliActionDiffItem `json:"frozen_diff,omitempty"`
	AgentRationale string              `json:"agent_rationale,omitempty"`
	TargetSummary  string              `json:"target_summary,omitempty"`
	ActionDigest   string              `json:"action_digest"`
	CanRemember    bool                `json:"can_remember"` // Always ignored/disabled on client.
	CommandPreview string              `json:"command_preview,omitempty"`
	RiskFlags      CliActionRiskFlags  `json:"risk_flags,omitempty"`
}

// --- Mail Canvas ---

type MailCanvasState struct {
	To           string  `json:"to"`
	Subject      string  `json:"subject"`
	Body         string  `json:"body,omitempty"`
	Status       string  `json:"status"` // "draft" | "sending" | "sent" | "declined" | "failed"
	SourceDigest string  `json:"source_digest"`
	CanEdit      bool    `json:"can_edit"`
	MessageID    *string `json:"message_id,omitempty"`
	Error        *string `json:"error,omitempty"`
}

type SendMailCanvasRequest struct {
	ConnectionID string `json:"connection_id"`
	RequestID    string `json:"request_id"`
	SourceDigest string `json:"source_digest"`
}

// --- Room Attachments, Team.md & History Shares ---

type MessageAttachmentUpload struct {
	ID        string    `json:"id"`
	RoomID    string    `json:"room_id"`
	Filename  string    `json:"filename"`
	MediaType string    `json:"media_type"`
	SizeBytes int64     `json:"size_bytes"`
	SHA256    string    `json:"sha256"`
	Status    string    `json:"status"`
	CreatedAt time.Time `json:"created_at"`
	ExpiresAt time.Time `json:"expires_at"`
}

type TeamMdParticipant struct {
	ActorID     string   `json:"actor_id"`
	Name        string   `json:"name"`
	Role        *string  `json:"role,omitempty"`
	ReceiveFrom []string `json:"receive_from"`
	ReportTo    []string `json:"report_to"`
}

type TeamMdDocument struct {
	CollaboratePattern string              `json:"collaborate_pattern"`
	TaskGoal           string              `json:"task_goal"`
	Orchestrator       TeamMdParticipant   `json:"orchestrator"`
	Members            []TeamMdParticipant `json:"members"`
	RawMarkdown        string              `json:"raw_markdown"`
	Revision           int64               `json:"revision"`
	UpdatedAt          time.Time           `json:"updated_at"`
}

type RoomHistoryShare struct {
	ID              string    `json:"id"`
	RoomName        string    `json:"room_name"`
	MessageCount    int       `json:"message_count"`
	SnapshotRoomSeq int64     `json:"snapshot_room_seq"`
	Revoked         bool      `json:"revoked"`
	Token           *string   `json:"token,omitempty"`
	CreatedAt       time.Time `json:"created_at"`
}

type RoomHistorySharePage struct {
	Items []RoomHistoryShare `json:"items"`
}

// --- Parsed Runtime Presentation Events ---

type AgentRuntimePlanStep struct {
	Content string `json:"content"`
	Status  string `json:"status"` // "pending" | "in_progress" | "completed"
}

type AgentRuntimeActivityContentBlock struct {
	Kind    string `json:"kind,omitempty"`
	Text    string `json:"text,omitempty"`
	Content string `json:"content,omitempty"`
	Code    string `json:"code,omitempty"`
	Lang    string `json:"language,omitempty"`
}

type AgentRuntimeExecutionFailure struct {
	Code           string  `json:"code"`
	RuntimeType    *string `json:"runtime_type,omitempty"`
	RuntimeVersion *string `json:"runtime_version,omitempty"`
}

// ParsedPresentationEvent unifies TeamHub AgentRuntime* persisted event kinds
// including usage.updated turn telemetry.
type ParsedPresentationEvent struct {
	Ordinal             int64
	Type                string // working_status_changed | stopped_status_changed | status.changed | plan_updated | plan.updated | activity_started | activity.started | activity_updated | activity.updated | activity_finished | activity.finished | presentation_output_created | presentation.output_created | usage.updated
	Status              string
	Stage               string
	Outcome             string
	Title               string
	Kind                string
	ActivityID          string
	Detail              string
	Explanation         string
	Steps               []AgentRuntimePlanStep
	ContentBlocks       []AgentRuntimeActivityContentBlock
	OutputID            string
	OutputKind          string
	OutputText          string
	Continues           bool
	UnconfirmedInputIDs []string
	Failure             *AgentRuntimeExecutionFailure
	Usage               *AgentRuntimeUsageUpdated
	Raw                 json.RawMessage
}

// ParsePresentationEvent decodes a persisted RoomRunPresentationEventRecord
// (wrapping {event_ordinal, segment_id, message_id, event: {...}}) into a typed view.
func ParsePresentationEvent(ev RuntimePresentationEvent) ParsedPresentationEvent {
	out := ParsedPresentationEvent{
		Ordinal: ev.EffectiveOrdinal(),
		Type:    ev.Type,
		Status:  ev.Status,
		Title:   ev.Title,
		Kind:    ev.Kind,
		Raw:     ev.Raw,
	}
	if out.Type == "" {
		out.Type = ev.EventType
	}
	type innerWire struct {
		EventOrdinal        int64                              `json:"event_ordinal"`
		Ordinal             int64                              `json:"ordinal"`
		Type                string                             `json:"type"`
		EventType           string                             `json:"event_type"`
		Status              string                             `json:"status"`
		Stage               string                             `json:"stage"`
		Outcome             string                             `json:"outcome"`
		Title               string                             `json:"title"`
		Summary             string                             `json:"summary"`
		Kind                string                             `json:"kind"`
		ActivityID          string                             `json:"activity_id"`
		Detail              string                             `json:"detail"`
		Explanation         string                             `json:"explanation"`
		Steps               []AgentRuntimePlanStep             `json:"steps"`
		Content             []AgentRuntimeActivityContentBlock `json:"content"`
		OutputID            string                             `json:"output_id"`
		OutputKind          string                             `json:"output_kind"`
		Text                string                             `json:"text"`
		Body                string                             `json:"body"`
		Continues           bool                               `json:"continues"`
		UnconfirmedInputIDs []string                           `json:"unconfirmed_input_ids"`
		Failure             *AgentRuntimeExecutionFailure      `json:"failure"`
	}

	// TeamHub wraps each item as {event_ordinal, segment_id, message_id?, event: {...}}.
	// Prefer the nested event payload when present; otherwise fall back to ev.Raw.
	payload := ev.Event
	if len(payload) == 0 && len(ev.Raw) > 0 {
		var env struct {
			EventOrdinal int64           `json:"event_ordinal"`
			Ordinal      int64           `json:"ordinal"`
			Event        json.RawMessage `json:"event"`
		}
		if json.Unmarshal(ev.Raw, &env) == nil {
			if env.EventOrdinal > 0 {
				out.Ordinal = env.EventOrdinal
			} else if env.Ordinal > 0 {
				out.Ordinal = env.Ordinal
			}
			if len(env.Event) > 0 && string(env.Event) != "null" {
				payload = env.Event
			}
		}
		if len(payload) == 0 {
			payload = ev.Raw
		}
	}
	if len(payload) == 0 {
		return out
	}

	var wire innerWire
	if json.Unmarshal(payload, &wire) == nil {
		if wire.EventOrdinal > 0 && out.Ordinal == 0 {
			out.Ordinal = wire.EventOrdinal
		} else if wire.Ordinal > 0 && out.Ordinal == 0 {
			out.Ordinal = wire.Ordinal
		}
		if wire.Type != "" {
			out.Type = wire.Type
		} else if wire.EventType != "" {
			out.Type = wire.EventType
		}
		if wire.Status != "" {
			out.Status = wire.Status
		}
		if wire.Stage != "" {
			out.Stage = wire.Stage
		}
		out.Outcome = wire.Outcome
		if wire.Title != "" {
			out.Title = wire.Title
		} else if wire.Summary != "" {
			out.Title = wire.Summary
		}
		if wire.Kind != "" {
			out.Kind = wire.Kind
		}
		out.ActivityID = wire.ActivityID
		out.Detail = wire.Detail
		out.Explanation = wire.Explanation
		out.Steps = wire.Steps
		out.ContentBlocks = wire.Content
		out.OutputID = wire.OutputID
		out.OutputKind = wire.OutputKind
		if wire.Text != "" {
			out.OutputText = wire.Text
		} else if wire.Body != "" {
			out.OutputText = wire.Body
		}
		out.Continues = wire.Continues
		out.UnconfirmedInputIDs = wire.UnconfirmedInputIDs
		out.Failure = wire.Failure
		if out.Type == "usage.updated" || out.Type == "usage_updated" {
			var usageEv AgentRuntimeUsageUpdated
			if json.Unmarshal(payload, &usageEv) == nil {
				out.Usage = &usageEv
			}
		}
	}
	return out
}

// --- Agent Availability, Permissions, Browser Connection & BYOK ---

type TenantAgentCurrentActivity struct {
	Summary string `json:"summary,omitempty"`
	RoomID  string `json:"room_id,omitempty"`
}

type TenantAgentAvailability struct {
	Status          string                      `json:"status"`
	Label           string                      `json:"label"`
	Reason          *string                     `json:"reason,omitempty"`
	ActiveTaskCount int64                       `json:"active_task_count"`
	CurrentActivity *TenantAgentCurrentActivity `json:"current_activity,omitempty"`
}

type TenantAgentAvailabilitySnapshot struct {
	ActorID      string                  `json:"actor_id"`
	Availability TenantAgentAvailability `json:"availability"`
}

type TenantAgentAvailabilityPage struct {
	Items []TenantAgentAvailabilitySnapshot `json:"items"`
	Page  PageMeta                          `json:"page"`
}

type ComputerPermissionEntry struct {
	ID               string `json:"id"`
	State            string `json:"state"`
	Prompt           string `json:"prompt"`
	RelaunchRequired bool   `json:"relaunch_required"`
}

type ComputerPermissionSubjectStatus struct {
	Subject     string                    `json:"subject"`
	Permissions []ComputerPermissionEntry `json:"permissions"`
}

type ComputerPermissionStatus struct {
	Host     string                            `json:"host"`
	Platform string                            `json:"platform"`
	Subjects []ComputerPermissionSubjectStatus `json:"subjects"`
}

type LocalComputerAppGrant struct {
	ID               string    `json:"id"`
	ComputerID       string    `json:"computer_id"`
	AgentActorID     string    `json:"agent_actor_id"`
	AgentDisplayName string    `json:"agent_display_name"`
	BundleID         string    `json:"bundle_id"`
	AppName          string    `json:"app_name"`
	CreatedAt        time.Time `json:"created_at"`
}

type LocalComputerAppGrantList struct {
	Items []LocalComputerAppGrant `json:"items"`
}

type BrowserPairingState struct {
	State     string     `json:"state"` // "pending" | "verifying" | "failed" | "expired" | "canceled"
	RequestID *string    `json:"request_id,omitempty"`
	Code      *string    `json:"code,omitempty"`
	ExpiresAt *time.Time `json:"expires_at,omitempty"`
	ErrorCode *string    `json:"error_code,omitempty"`
	Message   *string    `json:"message,omitempty"`
}

type BrowserConnectionStatus struct {
	Mode               string               `json:"mode"`
	Platform           string               `json:"platform"`
	State              string               `json:"state"`
	Browser            *string              `json:"browser,omitempty"`
	Extension          *string              `json:"extension,omitempty"`
	Profile            *string              `json:"profile,omitempty"`
	Message            *string              `json:"message,omitempty"`
	ConfiguredAt       *time.Time           `json:"configured_at,omitempty"`
	VerifiedAt         *time.Time           `json:"verified_at,omitempty"`
	PairingSupported   bool                 `json:"pairing_supported"`
	ExtensionInstalled bool                 `json:"extension_installed"`
	FileAccessAllowed  *bool                `json:"file_access_allowed,omitempty"`
	Pairing            *BrowserPairingState `json:"pairing,omitempty"`
}

type ByokEndpointInput struct {
	BaseURL       string  `json:"base_url"`
	Path          string  `json:"path"`
	Endpoint      string  `json:"endpoint"`
	Protocol      string  `json:"protocol"`
	APIKey        *string `json:"api_key,omitempty"`
	ReuseSavedKey *bool   `json:"reuse_saved_key,omitempty"`
}

type ByokInput struct {
	BaseURL       string  `json:"base_url"`
	Path          string  `json:"path"`
	Endpoint      string  `json:"endpoint"`
	Protocol      string  `json:"protocol"`
	ModelID       string  `json:"model_id"`
	APIKey        *string `json:"api_key,omitempty"`
	ReuseSavedKey *bool   `json:"reuse_saved_key,omitempty"`
	ContextWindow *int    `json:"context_window,omitempty"`
}

type ByokTestResult struct {
	Ok              bool       `json:"ok"`
	ModelID         string     `json:"model_id"`
	Protocol        string     `json:"protocol"`
	URL             string     `json:"url"`
	ContextWindow   int        `json:"context_window"`
	DetectedBackend *string    `json:"detected_backend,omitempty"`
	ModelInfo       *ByokModel `json:"model_info,omitempty"`
}

type ByokModel struct {
	ID                  string   `json:"id"`
	Name                *string  `json:"name,omitempty"`
	ContextWindow       *int     `json:"context_window,omitempty"`
	DetectedBackend     *string  `json:"detected_backend,omitempty"`
	State               *string  `json:"state,omitempty"`
	LoadedContextWindow *int     `json:"loaded_context_window,omitempty"`
	MaxContextWindow    *int     `json:"max_context_window,omitempty"`
	SizeBytes           *int64   `json:"size_bytes,omitempty"`
	VramBytes           *int64   `json:"vram_bytes,omitempty"`
	Quantization        *string  `json:"quantization,omitempty"`
	Architecture        *string  `json:"architecture,omitempty"`
	ParameterSize       *string  `json:"parameter_size,omitempty"`
	Publisher           *string  `json:"publisher,omitempty"`
	ModelType           *string  `json:"model_type,omitempty"`
	Capabilities        []string `json:"capabilities,omitempty"`
	ExpiresAt           *string  `json:"expires_at,omitempty"`
	BuildInfo           *string  `json:"build_info,omitempty"`
}

type ByokModelList struct {
	Models          []ByokModel `json:"models"`
	URL             string      `json:"url"`
	DetectedBackend *string     `json:"detected_backend,omitempty"`
}
