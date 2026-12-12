// Package externalchannel implements bidirectional external channel bridging
// (Slack, GitHub, Linear), per-agent "Who can ask" external asker ACLs,
// encrypted channel bindings, read-only untrusted thread context storage,
// Sponsor-locked access requests, and deterministic attribution watermarking.
package externalchannel

import (
	"errors"
	"strings"
	"time"
)

// Provider identifies a supported external channel integration.
type Provider string

const (
	// ProviderSlack represents Slack Events API / per-agent Slack App bindings.
	ProviderSlack Provider = "slack"
	// ProviderGitHub represents GitHub App issue/PR mention bindings.
	ProviderGitHub Provider = "github"
	// ProviderLinear represents Linear issue/comment mention and label bindings.
	ProviderLinear Provider = "linear"
)

// AskerStatus tracks whether an external asker entry is active or revoked.
type AskerStatus string

const (
	// AskerStatusActive permits the external user to trigger the bound Agent.
	AskerStatusActive AskerStatus = "active"
	// AskerStatusRevoked denies the external user from triggering the Agent.
	AskerStatusRevoked AskerStatus = "revoked"
)

const (
	// MaxActiveAskersPerAgent caps active external askers per Agent.
	MaxActiveAskersPerAgent = 200
	// MaxInboundBodyBytes caps inbound external callback bodies at 1 MiB.
	MaxInboundBodyBytes = 1 << 20
	// DefaultReplayWindow bounds allowed clock skew on signed timestamps.
	DefaultReplayWindow = 5 * time.Minute
	// DefaultLinkListLimit is the default page size for listing thread links.
	DefaultLinkListLimit = 50
	// MaxLinkListLimit is the maximum page size for listing thread links.
	MaxLinkListLimit = 200
)

// Agent API business actions owned by externalchannel.
const (
	ActionListExternalAskers    = "list_external_askers"
	ActionAllowExternalAsker    = "allow_external_asker"
	ActionRevokeExternalAsker   = "revoke_external_asker"
	ActionListExternalBindings  = "list_external_channel_bindings"
	ActionUpsertExternalBinding = "upsert_external_channel_binding"
	ActionDeleteExternalBinding = "delete_external_channel_binding"
	ActionListExternalLinks     = "list_external_conversation_links"
	ActionLeaveExternalThread   = "leave_external_thread"
	ActionBindExternalThread    = "bind_external_thread"
	ActionPrepareExternalReply  = "prepare_external_reply"
)

var (
	// ErrInvalid reports malformed or out-of-range input.
	ErrInvalid = errors.New("invalid external channel input")
	// ErrNotFound reports a missing Agent, binding, asker, or thread link.
	ErrNotFound = errors.New("external channel resource not found")
	// ErrForbidden reports that the caller is not permitted to perform the action.
	ErrForbidden = errors.New("external channel operation forbidden")
	// ErrConflict reports a conflicting binding or state transition.
	ErrConflict = errors.New("external channel state conflict")
	// ErrAskerLimitReached reports that the Agent already has 200 active askers.
	ErrAskerLimitReached = errors.New("agent external asker limit of 200 active users reached")
	// ErrSignatureInvalid reports a failed HMAC signature or replay window check.
	ErrSignatureInvalid = errors.New("external channel callback signature is invalid")
	// ErrStorageUnavailable reports that secretbox encryption is not configured.
	ErrStorageUnavailable = errors.New("external channel secret storage is unavailable")
	// ErrBindingDisabled reports that the matching channel binding is disabled.
	ErrBindingDisabled = errors.New("external channel binding is disabled")
	// ErrThreadMuted reports that the external thread was left/muted.
	ErrThreadMuted = errors.New("external conversation thread is muted")
)

// ParseProvider validates and normalizes a provider identifier.
func ParseProvider(raw string) (Provider, error) {
	switch Provider(strings.ToLower(strings.TrimSpace(raw))) {
	case ProviderSlack:
		return ProviderSlack, nil
	case ProviderGitHub:
		return ProviderGitHub, nil
	case ProviderLinear:
		return ProviderLinear, nil
	default:
		return "", ErrInvalid
	}
}

// Asker is one entry in an Agent's "Who can ask" external allowlist.
type Asker struct {
	ID               string      `json:"id"`
	TenantID         string      `json:"tenant_id"`
	AgentActorID     string      `json:"agent_actor_id"`
	Provider         Provider    `json:"provider"`
	WorkspaceID      string      `json:"workspace_id"`
	ExternalUserID   string      `json:"external_user_id"`
	DisplayName      string      `json:"display_name"`
	GrantedByActorID string      `json:"granted_by_actor_id"`
	Status           AskerStatus `json:"status"`
	CreatedAt        time.Time   `json:"created_at"`
	UpdatedAt        time.Time   `json:"updated_at"`
	RevokedAt        *time.Time  `json:"revoked_at,omitempty"`
}

// CredentialMetadata describes redacted credential presence without exposing
// plaintext secrets.
type CredentialMetadata struct {
	HasSigningSecret      bool   `json:"has_signing_secret"`
	HasBotToken           bool   `json:"has_bot_token"`
	HasConfigRefreshToken bool   `json:"has_config_refresh_token"`
	SigningSecretPreview  string `json:"signing_secret_preview,omitempty"`
}

// BindingCredentials is the plaintext credential envelope encrypted with
// secretbox before database persistence.
type BindingCredentials struct {
	SigningSecret      string `json:"signing_secret,omitempty"`
	BotToken           string `json:"bot_token,omitempty"`
	ConfigRefreshToken string `json:"config_refresh_token,omitempty"`
}

// Binding maps an Agent to an external Slack workspace, GitHub repository/org,
// or Linear workspace/team.
type Binding struct {
	ID                  string             `json:"id"`
	TenantID            string             `json:"tenant_id"`
	AgentActorID        string             `json:"agent_actor_id"`
	Provider            Provider           `json:"provider"`
	WorkspaceID         string             `json:"workspace_id"`
	WorkspaceName       string             `json:"workspace_name"`
	ExternalBotID       string             `json:"external_bot_id"`
	ExternalBotHandle   string             `json:"external_bot_handle"`
	OwnerExternalUserID string             `json:"owner_external_user_id"`
	DefaultRoomID       *string            `json:"default_room_id,omitempty"`
	RelayRouteID        string             `json:"relay_route_id"`
	Credentials         CredentialMetadata `json:"credentials"`
	MirrorOwnerReplies  bool               `json:"mirror_owner_replies"`
	Enabled             bool               `json:"enabled"`
	CreatedByActorID    string             `json:"created_by_actor_id"`
	CreatedAt           time.Time          `json:"created_at"`
	UpdatedAt           time.Time          `json:"updated_at"`
}

// ConversationLink maps an external Slack/GitHub/Linear thread to a Linger
// Room, thread root message, and optional delegated Task.
type ConversationLink struct {
	ID                    string     `json:"id"`
	TenantID              string     `json:"tenant_id"`
	BindingID             *string    `json:"binding_id,omitempty"`
	AgentActorID          string     `json:"agent_actor_id"`
	Provider              Provider   `json:"provider"`
	WorkspaceID           string     `json:"workspace_id"`
	ChannelID             string     `json:"channel_id"`
	ThreadID              string     `json:"thread_id"`
	RoomID                string     `json:"room_id"`
	ThreadRootMessageID   *string    `json:"thread_root_message_id,omitempty"`
	TaskID                *string    `json:"task_id,omitempty"`
	TriggerExternalUserID string     `json:"trigger_external_user_id"`
	TriggerDisplayName    string     `json:"trigger_display_name"`
	TriggeredByOwner      bool       `json:"triggered_by_owner"`
	ExternalURL           string     `json:"external_url"`
	DeepLink              DeepLink   `json:"deep_link"`
	MutedAt               *time.Time `json:"muted_at,omitempty"`
	MutedByActorID        *string    `json:"muted_by_actor_id,omitempty"`
	LastInboundAt         *time.Time `json:"last_inbound_at,omitempty"`
	LastOutboundAt        *time.Time `json:"last_outbound_at,omitempty"`
	CreatedAt             time.Time  `json:"created_at"`
	UpdatedAt             time.Time  `json:"updated_at"`
}

// ContextEntry stores one non-allowlisted external comment inside an
// already-linked external thread as strictly untrusted read-only context.
type ContextEntry struct {
	ID                string    `json:"id"`
	LinkID            string    `json:"link_id"`
	ExternalUserID    string    `json:"external_user_id"`
	DisplayName       string    `json:"display_name"`
	ExternalMessageID string    `json:"external_message_id"`
	Body              string    `json:"body"`
	CanAuthorize      bool      `json:"can_authorize"`
	ReceivedAt        time.Time `json:"received_at"`
}

// DeepLink describes an "Open in Linger" link attached to external replies.
type DeepLink struct {
	Label string `json:"label"`
	URL   string `json:"url"`
}

// AllowAskerInput adds or re-activates one external asker on an Agent.
type AllowAskerInput struct {
	Provider       Provider
	WorkspaceID    string
	ExternalUserID string
	DisplayName    string
}

// CreateBindingInput registers an external channel binding for an Agent.
type CreateBindingInput struct {
	Provider            Provider
	WorkspaceID         string
	WorkspaceName       string
	ExternalBotID       string
	ExternalBotHandle   string
	OwnerExternalUserID string
	DefaultRoomID       *string
	SigningSecret       string
	BotToken            string
	ConfigRefreshToken  string
	MirrorOwnerReplies  *bool
	Enabled             *bool
}

// UpdateBindingInput updates an existing external channel binding.
type UpdateBindingInput struct {
	WorkspaceName       *string
	ExternalBotID       *string
	ExternalBotHandle   *string
	OwnerExternalUserID *string
	DefaultRoomID       *string
	ClearDefaultRoomID  bool
	SigningSecret       *string
	BotToken            *string
	ConfigRefreshToken  *string
	MirrorOwnerReplies  *bool
	Enabled             *bool
}

// InboundOutcome reports how an inbound external channel event was processed.
type InboundOutcome struct {
	Status           string `json:"status"`
	Challenge        string `json:"challenge,omitempty"`
	LinkID           string `json:"link_id,omitempty"`
	RoomID           string `json:"room_id,omitempty"`
	MessageID        string `json:"message_id,omitempty"`
	DecisionID       string `json:"decision_id,omitempty"`
	ContextEntryID   string `json:"context_entry_id,omitempty"`
	CanAuthorize     bool   `json:"can_authorize"`
	Executed         bool   `json:"executed"`
	TriggeredByOwner bool   `json:"triggered_by_owner"`
	Unmuted          bool   `json:"unmuted,omitempty"`
}

// OutboundReplyInput builds a mirrored outbound reply for a linked external
// conversation.
type OutboundReplyInput struct {
	LinkID             string
	Body               string
	AuthoredByOwner    bool
	IncludeDeepLink    bool
	IncludeAttribution bool
}

// OutboundReply is the formatted outbound payload with deterministic
// attribution watermark (for non-owner triggers) and Open in Linger deep link.
type OutboundReply struct {
	LinkID              string   `json:"link_id"`
	Provider            Provider `json:"provider"`
	WorkspaceID         string   `json:"workspace_id"`
	ChannelID           string   `json:"channel_id"`
	ThreadID            string   `json:"thread_id"`
	Body                string   `json:"body"`
	AttributionApplied  bool     `json:"attribution_applied"`
	AttributionFooter   string   `json:"attribution_footer,omitempty"`
	DeepLink            DeepLink `json:"deep_link"`
	SkippedMirrorPolicy bool     `json:"skipped_mirror_policy"`
}
