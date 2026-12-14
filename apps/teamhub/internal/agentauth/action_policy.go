package agentauth

import (
	"context"
	"fmt"
	"maps"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
)

// ActionTier classifies an Agent CLI action's security tier in the single-source
// action policy table.
type ActionTier string

const (
	// ActionTierLegacy marks pre-Wave-0 existing actions whose historical
	// capability semantics are preserved verbatim.
	ActionTierLegacy ActionTier = "legacy"
	// ActionTierA marks Wave 0+ read-only or bounded self-contained queries.
	ActionTierA ActionTier = "tier_a"
	// ActionTierB marks Wave 0+ AnotherMe-only bounded mutations that cannot run
	// under read_only_sweep, Task alter_ego, or external non-Owner taint.
	ActionTierB ActionTier = "tier_b"
	// ActionTierC marks Wave 0+ high-risk or destructive mutations that require
	// an explicit one-time Sponsor cli_action_confirmation card and cannot run
	// under read_only_sweep, Task alter_ego, or external non-Owner taint.
	ActionTierC ActionTier = "tier_c"
)

// ActionPolicy declaratively specifies the fail-closed security gates enforced
// for one registered Agent CLI action. Any action absent from the policy table
// fails closed with ErrForbidden.
type ActionPolicy struct {
	Tier                     ActionTier
	ReadOnlySweepAllowed     bool
	TaskContextAllowed       bool
	ExternalNonOwnerAllowed  bool
	GeneralAgentAllowed      bool
	Stage1SensitiveWrite     bool
	RequiresConfirmationCard bool
	ExternalChannelWrite     bool
	CommentAction            bool
}

// actionPolicyTable is the single declarative source of truth for every Agent
// CLI action authorized by TeamHub. Callers inspect it via LookupActionPolicy
// and AllActionPolicies so the underlying static table remains immutable.
var actionPolicyTable = map[string]ActionPolicy{
	// Messaging and Room collaboration (pre-Wave-0 legacy).
	"send_message": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"send_message_sequence": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"send_direct_message": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"hand_off_to_room": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"send_emoji": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"ask_user": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"show_fragment": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"create_room": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"create_team_md": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"add_room_member": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},

	// Documents and Artifacts (pre-Wave-0 legacy).
	"create_document": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"apply_document_semantic_mutation": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"get_document_comment_thread": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		CommentAction:           true,
	},
	"reply_document_comment": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
		CommentAction:           true,
	},
	"replace_document_comment_text": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
		CommentAction:           true,
	},
	"upload_artifacts": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"upload_artifact_tree": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},

	// Delegated Tasks and specialist dispatch (pre-Wave-0 legacy).
	"create_task": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"check_task": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"send_task": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"stop_task": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"update_task": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"dispatch_agent": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},

	// Routines (pre-Wave-0 legacy).
	"list_routines": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"create_routine": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"update_routine": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"delete_routine": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"enable_routine": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"pause_routine": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"run_routine": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"get_routine_trigger_options": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"watch_pr_routine": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"stop_watch_pr_routine": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},

	// Agent registry and Bot packages (pre-Wave-0 legacy).
	"list_agent_templates": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"list_available_agents": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"get_agent": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"create_agent": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"update_agent": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"list_agent_avatars": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"update_agent_avatar": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"export_agent_package": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"import_agent_package": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},

	// Connected apps (pre-Wave-0 legacy).
	"list_connected_apps": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"search_app_tools": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"execute_app_tool": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"manage_auto_reminders": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},

	// Personal and Account profile (pre-Wave-0 legacy, AnotherMe-only).
	"get_personal_profile": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     false,
	},
	"get_personal_goals": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     false,
	},
	"write_personal_profile": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"start_personal_profile_build": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"get_account_profile": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     false,
	},
	"update_account_profile": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},

	// Computer, browser, web search, MCP, and local media (pre-Wave-0 legacy).
	"request_browser_connection": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"read_computer_permissions": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"request_computer_permission": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"web_search": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"list_mcp_servers": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"generate_local_media": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},

	// Proactive mandates and subscriptions (pre-Wave-0 legacy, AnotherMe-only).
	"record_shadow_divergence": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     false,
	},
	"act_under_mandate": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"list_proactive_subscriptions": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"drop_proactive_subscription": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},

	// Herdr and Herdr-Core (pre-Wave-0 legacy; call_herdr_core uses tool-level read-only check).
	"ask_herdr_pane": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"ask_herdr_core_terminal": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"call_herdr_core": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},

	// Webhooks (pre-Wave-0 legacy).
	"create_webhook": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"list_webhooks": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"get_webhook": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"update_webhook": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"rotate_webhook_secret": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"delete_webhook": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"list_webhook_deliveries": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"check_webhook": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},

	// Look Around (pre-Wave-0 legacy).
	"get_look_around_config": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"update_look_around_config": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"trigger_look_around_run": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"list_look_around_suggestions": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"create_look_around_suggestion": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},

	// External channels and ACLs (pre-Wave-0 legacy).
	"list_external_askers": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"allow_external_asker": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
		ExternalChannelWrite:    true,
	},
	"revoke_external_asker": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
		ExternalChannelWrite:    true,
	},
	"list_external_channel_bindings": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"upsert_external_channel_binding": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
		ExternalChannelWrite:    true,
	},
	"delete_external_channel_binding": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
		ExternalChannelWrite:    true,
	},
	"list_external_conversation_links": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"leave_external_thread": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
		ExternalChannelWrite:    true,
	},
	"bind_external_thread": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
		ExternalChannelWrite:    true,
	},
	"prepare_external_reply": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},

	// Personal knowledge and Tracking Items (pre-Wave-0 legacy).
	"search_knowledge": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"read_knowledge": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"list_tracking_items": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"add_tracking_item": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"update_tracking_item": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"complete_tracking_item": {
		Tier:                    ActionTierLegacy,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	},
	"wiki_sync_export": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"wiki_sync_pull": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"wiki_garden_export": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"wiki_propose": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},

	// Wave 1A: Privacy Airlock & Hybrid Router.
	"privacy_status": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"privacy_savings": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"privacy_savings_set_reference": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"privacy_policy_set": {
		Tier:                     ActionTierC,
		ReadOnlySweepAllowed:     false,
		TaskContextAllowed:       false,
		ExternalNonOwnerAllowed:  false,
		GeneralAgentAllowed:      false,
		Stage1SensitiveWrite:     true,
		RequiresConfirmationCard: true,
	},
	"privacy_glossary_add": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"privacy_glossary_remove": {
		Tier:                     ActionTierC,
		ReadOnlySweepAllowed:     false,
		TaskContextAllowed:       false,
		ExternalNonOwnerAllowed:  false,
		GeneralAgentAllowed:      false,
		Stage1SensitiveWrite:     true,
		RequiresConfirmationCard: true,
	},
	"privacy_glossary_clear": {
		Tier:                     ActionTierC,
		ReadOnlySweepAllowed:     false,
		TaskContextAllowed:       false,
		ExternalNonOwnerAllowed:  false,
		GeneralAgentAllowed:      false,
		Stage1SensitiveWrite:     true,
		RequiresConfirmationCard: true,
	},
	"privacy_vault_clear": {
		Tier:                     ActionTierC,
		ReadOnlySweepAllowed:     false,
		TaskContextAllowed:       false,
		ExternalNonOwnerAllowed:  false,
		GeneralAgentAllowed:      false,
		Stage1SensitiveWrite:     true,
		RequiresConfirmationCard: true,
	},

	// Wave 1A: Local Models, Mirror, Kit, Model Source, BYOK, and Magpie Gateway.
	"models_status": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"models_list": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"models_refresh": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"models_load": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"models_load_force": {
		Tier:                     ActionTierC,
		ReadOnlySweepAllowed:     false,
		TaskContextAllowed:       false,
		ExternalNonOwnerAllowed:  false,
		GeneralAgentAllowed:      false,
		Stage1SensitiveWrite:     true,
		RequiresConfirmationCard: true,
	},
	"models_unload": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"models_cancel": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"models_download": {
		Tier:                     ActionTierC,
		ReadOnlySweepAllowed:     false,
		TaskContextAllowed:       false,
		ExternalNonOwnerAllowed:  false,
		GeneralAgentAllowed:      false,
		Stage1SensitiveWrite:     true,
		RequiresConfirmationCard: true,
	},
	"models_remove": {
		Tier:                     ActionTierC,
		ReadOnlySweepAllowed:     false,
		TaskContextAllowed:       false,
		ExternalNonOwnerAllowed:  false,
		GeneralAgentAllowed:      false,
		Stage1SensitiveWrite:     true,
		RequiresConfirmationCard: true,
	},
	"models_mirror_get": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"models_mirror_set": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"models_mirror_redetect": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"models_kit_status": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"models_kit_apply": {
		Tier:                     ActionTierC,
		ReadOnlySweepAllowed:     false,
		TaskContextAllowed:       false,
		ExternalNonOwnerAllowed:  false,
		GeneralAgentAllowed:      false,
		Stage1SensitiveWrite:     true,
		RequiresConfirmationCard: true,
	},
	"models_source_switch": {
		Tier:                     ActionTierC,
		ReadOnlySweepAllowed:     false,
		TaskContextAllowed:       false,
		ExternalNonOwnerAllowed:  false,
		GeneralAgentAllowed:      false,
		Stage1SensitiveWrite:     true,
		RequiresConfirmationCard: true,
	},
	"models_byok_list": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
	},
	"models_byok_test": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
	},
	"models_magpie_status": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"models_magpie_models": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"models_magpie_takeover": {
		Tier:                     ActionTierC,
		ReadOnlySweepAllowed:     false,
		TaskContextAllowed:       false,
		ExternalNonOwnerAllowed:  false,
		GeneralAgentAllowed:      false,
		Stage1SensitiveWrite:     true,
		RequiresConfirmationCard: true,
	},
	"models_magpie_restore": {
		Tier:                     ActionTierC,
		ReadOnlySweepAllowed:     false,
		TaskContextAllowed:       false,
		ExternalNonOwnerAllowed:  false,
		GeneralAgentAllowed:      false,
		Stage1SensitiveWrite:     true,
		RequiresConfirmationCard: true,
	},

	// Wave 1A: System Telemetry Snapshot.
	"system_status": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},

	// PR-21 (Wave 1B): Local Jury & Overnight MAGI Reading Club.
	"jury_guard": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"jury_run": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"jury_post_verdict": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},

	// Phase 1B: Unified cross-layer L1-L4 memory forget.
	"forget_memory": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},

	// Phase 3A: Agent Work Item hierarchy, deliverables, and Close Guard CLI.
	"work_item_list": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"work_item_get": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"work_item_create": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"work_item_update": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},
	"work_item_transition": {
		Tier:                    ActionTierLegacy,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    true,
	},

	// AnotherMe Crew Diagnosis & Division-of-Labor (Item 122).
	// Strictly AnotherMe-only and owner-scoped; never grants apply or undo.
	"get_crew_overview": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
	},
	"dry_run_crew": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
	},
	"resolve_crew_route": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
	},
	"diagnose_crew": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},

	// Sidebar organization and custom Room groups CLI parity.
	"sidebar_organization_get": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"sidebar_organization_update": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"sidebar_organization_pin": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},

	// Needs You inbox CLI parity (Wave 2).
	"inbox_needs_you_list": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"inbox_needs_you_snooze": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"inbox_needs_you_unsnooze": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},

	// Room lifecycle CLI parity (Wave 2).
	"room_get": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"room_update": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"room_archive_update": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"room_delete": {
		Tier:                     ActionTierC,
		ReadOnlySweepAllowed:     false,
		TaskContextAllowed:       false,
		ExternalNonOwnerAllowed:  false,
		GeneralAgentAllowed:      false,
		Stage1SensitiveWrite:     true,
		RequiresConfirmationCard: true,
	},

	// Message pinning CLI parity (Wave 2).
	"message_pins_list": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"message_pin_add": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"message_pin_remove": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},

	// Personal Wiki & Memory CLI parity (Wave 2).
	"wiki_status": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"wiki_refresh": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"wiki_preview": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"wiki_graph": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"wiki_related": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"wiki_annotations_list": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"wiki_annotations_add": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"wiki_annotations_update": {
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	},
	"wiki_annotations_delete": {
		Tier:                     ActionTierC,
		ReadOnlySweepAllowed:     false,
		TaskContextAllowed:       false,
		ExternalNonOwnerAllowed:  false,
		GeneralAgentAllowed:      false,
		Stage1SensitiveWrite:     true,
		RequiresConfirmationCard: true,
	},
	"wiki_memory_list": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
	"wiki_memory_get": {
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
	},
}

// LookupActionPolicy returns the declared ActionPolicy for action. Any action
// missing from the static policy table reports ok=false and fails closed.
func LookupActionPolicy(action string) (ActionPolicy, bool) {
	policy, ok := actionPolicyTable[action]
	return policy, ok
}

// AllActionPolicies returns a defensive copy of every declared ActionPolicy so
// tests and Parity Gate cross-checks can audit the full table without mutating it.
func AllActionPolicies() map[string]ActionPolicy {
	return maps.Clone(actionPolicyTable)
}

// ValidateActionPolicy verifies the security invariants required of an
// ActionPolicy entry before it may admit any Agent action.
func ValidateActionPolicy(action string, policy ActionPolicy) error {
	if strings.TrimSpace(action) == "" || strings.TrimSpace(action) != action {
		return fmt.Errorf("%w: action name is empty or has surrounding whitespace", ErrForbidden)
	}
	switch policy.Tier {
	case ActionTierLegacy:
		return nil
	case ActionTierA:
		if policy.RequiresConfirmationCard {
			return fmt.Errorf("%w: tier_a action %q must not require confirmation card", ErrForbidden, action)
		}
		return nil
	case ActionTierB:
		if policy.ReadOnlySweepAllowed || policy.ExternalNonOwnerAllowed || policy.TaskContextAllowed ||
			!policy.Stage1SensitiveWrite || policy.GeneralAgentAllowed {
			return fmt.Errorf("%w: tier_b action %q violates fail-closed tier invariants", ErrForbidden, action)
		}
		return nil
	case ActionTierC:
		if policy.ReadOnlySweepAllowed || policy.ExternalNonOwnerAllowed || policy.TaskContextAllowed ||
			!policy.Stage1SensitiveWrite || !policy.RequiresConfirmationCard {
			return fmt.Errorf("%w: tier_c action %q violates fail-closed tier invariants", ErrForbidden, action)
		}
		return nil
	default:
		return fmt.Errorf("%w: unknown action tier %q for %q", ErrForbidden, policy.Tier, action)
	}
}

func policyReadOnlySweepAllowed(ctx context.Context, action string, policy ActionPolicy) bool {
	if policy.Tier == ActionTierB || policy.Tier == ActionTierC {
		return false
	}
	if action == "call_herdr_core" {
		return IsReadOnlyHerdrCoreTool(HerdrCoreToolFromContext(ctx))
	}
	return policy.ReadOnlySweepAllowed
}

func policyTaskContextBlocked(policy ActionPolicy) bool {
	if policy.Tier == ActionTierB || policy.Tier == ActionTierC {
		return true
	}
	return !policy.TaskContextAllowed
}

func policyExternalNonOwnerBlocked(policy ActionPolicy) bool {
	if policy.Tier == ActionTierB || policy.Tier == ActionTierC {
		return true
	}
	return !policy.ExternalNonOwnerAllowed
}

func policyStage1SensitiveWrite(ctx context.Context, action string, policy ActionPolicy) bool {
	if policy.Tier == ActionTierB || policy.Tier == ActionTierC {
		return true
	}
	if policy.Tier != ActionTierLegacy && !policy.ExternalNonOwnerAllowed {
		return true
	}
	if action == "call_herdr_core" {
		return !IsReadOnlyHerdrCoreTool(HerdrCoreToolFromContext(ctx))
	}
	if !policy.TaskContextAllowed {
		return true
	}
	return policy.Stage1SensitiveWrite
}

// enforceActionPolicy evaluates the declared ActionPolicy gates against a
// resolved Authorization. Unregistered or invalid policies always fail closed.
func enforceActionPolicy(ctx context.Context, i Authorization, action string, policy ActionPolicy) error {
	if err := ValidateActionPolicy(action, policy); err != nil {
		return ErrForbidden
	}
	if !validPolicyMode(i.PolicyMode) {
		return ErrForbidden
	}
	if i.PolicyMode == agentcredential.PolicyModeReadOnlySweep && !policyReadOnlySweepAllowed(ctx, action, policy) {
		return ErrReadOnlySweepForbidden
	}
	if i.ParticipantTaskID != "" && policyTaskContextBlocked(policy) {
		return ErrTaskContextForbidden
	}
	if i.ExternalAttribution.ExternalNonOwner && policyExternalNonOwnerBlocked(policy) {
		return ErrExternalNonOwnerForbidden
	}
	if i.Principal == nil {
		return ErrForbidden
	}
	if policy.Tier == ActionTierB && i.AgentType != "anotherme" {
		return ErrForbidden
	}
	if !policy.GeneralAgentAllowed && i.AgentType != "anotherme" {
		return ErrForbidden
	}
	return nil
}
