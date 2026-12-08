package agentauth

import (
	"context"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
)

func TestReadOnlySweepActionAllowlist(t *testing.T) {
	allowed := []string{
		"create_look_around_suggestion",
		"get_look_around_config",
		"list_look_around_suggestions",
		"search_knowledge",
		"read_knowledge",
		"list_tracking_items",
		"list_agent_templates",
		"list_available_agents",
		"get_agent",
		"list_routines",
		"list_connected_apps",
		"search_app_tools",
		"get_personal_profile",
		"get_account_profile",
		"read_computer_permissions",
		"web_search",
		"list_mcp_servers",
		"list_proactive_subscriptions",
		"list_webhooks",
		"get_webhook",
		"list_webhook_deliveries",
		"list_subscription_accounts",
		"read_subscription_accounts_usage",
		"list_external_askers",
		"list_external_channel_bindings",
		"list_external_conversation_links",
		"get_document_comment_thread",
	}
	for _, action := range allowed {
		if !ReadOnlySweepAllowedAction(context.Background(), action) {
			t.Errorf("ReadOnlySweepAllowedAction(%q) = false, want true", action)
		}
	}

	denied := []string{
		"send_message",
		"send_message_sequence",
		"send_direct_message",
		"hand_off_to_room",
		"send_emoji",
		"ask_user",
		"show_fragment",
		"create_document",
		"apply_document_semantic_mutation",
		"create_room",
		"create_team_md",
		"add_room_member",
		"create_task",
		"send_task",
		"stop_task",
		"update_task",
		"dispatch_agent",
		"create_routine",
		"update_routine",
		"delete_routine",
		"enable_routine",
		"pause_routine",
		"run_routine",
		"execute_app_tool",
		"manage_auto_reminders",
		"prepare_external_reply",
		"allow_external_asker",
		"revoke_external_asker",
		"upsert_external_channel_binding",
		"delete_external_channel_binding",
		"leave_external_thread",
		"update_look_around_config",
		"trigger_look_around_run",
		"export_agent_package",
		"import_agent_package",
		"wiki_sync_export",
		"wiki_sync_pull",
		"wiki_garden_export",
		"create_webhook",
		"delete_webhook",
		"add_subscription_account",
		"remove_subscription_account",
		"create_agent",
		"update_agent",
		"write_personal_profile",
		"update_account_profile",
		"generate_local_media",
	}
	for _, action := range denied {
		if ReadOnlySweepAllowedAction(context.Background(), action) {
			t.Errorf("ReadOnlySweepAllowedAction(%q) = true, want false", action)
		}
	}
}

func TestReadOnlySweepHerdrCoreToolEnforcement(t *testing.T) {
	if ReadOnlySweepAllowedAction(context.Background(), "call_herdr_core") {
		t.Fatal("call_herdr_core without tool name must be rejected under read_only_sweep")
	}
	for _, readOnlyTool := range []string{
		"doc_get", "file_read", "get", "list", "machines", "read", "status", "templates",
		"worktree_file", "worktree_list", "worktree_status", "worktree_tree",
	} {
		ctx := WithHerdrCoreTool(context.Background(), readOnlyTool)
		if !ReadOnlySweepAllowedAction(ctx, "call_herdr_core") {
			t.Errorf("read-only herdr-core tool %q was denied under read_only_sweep", readOnlyTool)
		}
	}
	for _, mutatingTool := range []string{
		"exec", "run", "send", "create", "kill", "stop", "file_write", "file_edit",
		"worktree_create", "worktree_delete", "worktree_commit", "wait",
	} {
		ctx := WithHerdrCoreTool(context.Background(), mutatingTool)
		if ReadOnlySweepAllowedAction(ctx, "call_herdr_core") {
			t.Errorf("mutating herdr-core tool %q was allowed under read_only_sweep", mutatingTool)
		}
	}
}

func TestExternalNonOwnerBlockedActions(t *testing.T) {
	for _, blocked := range []string{
		"allow_external_asker",
		"revoke_external_asker",
		"upsert_external_channel_binding",
		"delete_external_channel_binding",
		"leave_external_thread",
		"dispatch_agent",
		"export_agent_package",
		"import_agent_package",
		"wiki_sync_export",
		"wiki_sync_pull",
		"wiki_garden_export",
		"update_look_around_config",
		"trigger_look_around_run",
		"create_webhook",
		"update_webhook",
		"rotate_webhook_secret",
		"delete_webhook",
		"add_subscription_account",
		"update_subscription_account",
		"remove_subscription_account",
		"reset_subscription_account_cooldown",
		"create_agent",
		"update_agent",
	} {
		if !externalNonOwnerBlockedAction(blocked) {
			t.Errorf("externalNonOwnerBlockedAction(%q) = false, want true", blocked)
		}
	}
	for _, allowedWithFurtherChecks := range []string{
		"send_message",
		"execute_app_tool",
		"prepare_external_reply",
		"search_knowledge",
		"create_task",
	} {
		if externalNonOwnerBlockedAction(allowedWithFurtherChecks) {
			t.Errorf("externalNonOwnerBlockedAction(%q) = true, want false", allowedWithFurtherChecks)
		}
	}
}

func TestTaskContextBlocksExternalChannelAdminActions(t *testing.T) {
	for _, action := range []string{
		"create_room",
		"send_direct_message",
		"allow_external_asker",
		"revoke_external_asker",
		"upsert_external_channel_binding",
		"delete_external_channel_binding",
		"leave_external_thread",
		"dispatch_agent",
		"export_agent_package",
		"import_agent_package",
		"wiki_sync_export",
		"wiki_sync_pull",
		"wiki_garden_export",
		"update_look_around_config",
		"trigger_look_around_run",
	} {
		if !taskContextBlocked(action) {
			t.Errorf("taskContextBlocked(%q) = false, want true", action)
		}
	}
}

func TestLookAroundContextCapabilities(t *testing.T) {
	lookAroundAuth := Authorization{
		Principal:  &agentcredential.Principal{AgentType: "general"},
		Target:     Target{Kind: agentcredential.ContextKindLookAround, ID: "la_run_1"},
		PolicyMode: agentcredential.PolicyModeReadOnlySweep,
	}
	if !businessCapability(lookAroundAuth, "create_look_around_suggestion") {
		t.Fatal("look_around context must allow create_look_around_suggestion")
	}
	if !businessCapability(lookAroundAuth, "search_knowledge") {
		t.Fatal("look_around context must allow search_knowledge")
	}
}
