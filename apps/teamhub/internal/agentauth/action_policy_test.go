package agentauth

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
)

func TestActionPolicyTableInvariantsAndDefensiveCopy(t *testing.T) {
	t.Parallel()

	all := AllActionPolicies()
	if len(all) != 262 {
		t.Fatalf("expected 262 actions in policy table, got %d", len(all))
	}
	if policy, ok := LookupActionPolicy("whoami_capabilities"); !ok || policy.Tier != ActionTierA || !policy.ReadOnlySweepAllowed || !policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed || policy.RequiresConfirmationCard || policy.Stage1SensitiveWrite {
		t.Fatalf("unexpected whoami_capabilities policy: ok=%v policy=%+v", ok, policy)
	}
	for _, wave4Action := range []string{"confirmation_status_get", "events_stream"} {
		if policy, ok := LookupActionPolicy(wave4Action); !ok || policy.Tier != ActionTierA || !policy.ReadOnlySweepAllowed || !policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed || policy.RequiresConfirmationCard || policy.Stage1SensitiveWrite {
			t.Fatalf("unexpected %s policy: ok=%v policy=%+v", wave4Action, ok, policy)
		}
	}
	for _, wave6Action := range []string{"brief_today", "room_catchup"} {
		if policy, ok := LookupActionPolicy(wave6Action); !ok || policy.Tier != ActionTierA || !policy.ReadOnlySweepAllowed || !policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed || policy.RequiresConfirmationCard || policy.Stage1SensitiveWrite {
			t.Fatalf("unexpected %s policy: ok=%v policy=%+v", wave6Action, ok, policy)
		}
	}
	if policy, ok := LookupActionPolicy("run_local_ocr"); !ok || policy.Tier != ActionTierA || !policy.ReadOnlySweepAllowed || !policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed || policy.Stage1SensitiveWrite {
		t.Fatalf("unexpected run_local_ocr policy: ok=%v policy=%+v", ok, policy)
	}
	for _, tc := range []struct {
		action      string
		write, task bool
	}{
		{"check_web_site_authorization", false, true},
		{"read_web_local_search", false, true},
		{"request_web_site_authorization", true, true},
		{"record_web_site_receipt", true, true},
		{"record_web_search_notice", true, true},
		{"update_web_local_search", true, false},
	} {
		policy, ok := LookupActionPolicy(tc.action)
		if !ok || policy.ExternalNonOwnerAllowed || policy.ReadOnlySweepAllowed || !policy.GeneralAgentAllowed ||
			policy.Stage1SensitiveWrite != tc.write || policy.TaskContextAllowed != tc.task {
			t.Fatalf("unexpected %s policy: %+v", tc.action, policy)
		}
	}
	if policy, ok := LookupActionPolicy("manage_event_listener_routine"); !ok || policy.Tier != ActionTierLegacy || policy.ReadOnlySweepAllowed || policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed || !policy.Stage1SensitiveWrite {
		t.Fatalf("unexpected manage_event_listener_routine policy: ok=%v policy=%+v", ok, policy)
	}
	if policy, ok := LookupActionPolicy("report_routine_source_failure"); !ok || policy.Tier != ActionTierLegacy || policy.ReadOnlySweepAllowed || !policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed {
		t.Fatalf("unexpected report_routine_source_failure policy: ok=%v policy=%+v", ok, policy)
	}
	if policy, ok := LookupActionPolicy("request_secure_form"); !ok || policy.Tier != ActionTierLegacy || policy.ReadOnlySweepAllowed || !policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed || !policy.Stage1SensitiveWrite {
		t.Fatalf("unexpected request_secure_form policy: ok=%v policy=%+v", ok, policy)
	}
	if policy, ok := LookupActionPolicy("list_routine_runs"); !ok || policy.Tier != ActionTierA || !policy.ReadOnlySweepAllowed || !policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed {
		t.Fatalf("unexpected list_routine_runs policy: ok=%v policy=%+v", ok, policy)
	}
	for _, p1Write := range []string{"cancel_routine_run", "tidy_memory"} {
		if policy, ok := LookupActionPolicy(p1Write); !ok || policy.Tier != ActionTierLegacy || policy.ReadOnlySweepAllowed || policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed || !policy.Stage1SensitiveWrite {
			t.Fatalf("unexpected %s policy: ok=%v policy=%+v", p1Write, ok, policy)
		}
	}
	for _, readAction := range []string{
		"room_get", "message_pins_list", "side_chat_list", "side_chat_compare",
		"wiki_status", "wiki_related",
		"studio_snapshot", "studio_timelapse", "alchemy_status", "widgets_list",
		"briefing_asr_status", "briefing_tts_status",
	} {
		if policy, ok := LookupActionPolicy(readAction); !ok || policy.Tier != ActionTierA || !policy.ReadOnlySweepAllowed || !policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed || policy.RequiresConfirmationCard {
			t.Fatalf("unexpected Tier A policy for %q: ok=%v policy=%+v", readAction, ok, policy)
		}
	}
	for _, probeAction := range []string{"briefing_asr_refresh", "briefing_tts_refresh"} {
		if policy, ok := LookupActionPolicy(probeAction); !ok || policy.Tier != ActionTierA || policy.ReadOnlySweepAllowed || !policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed || policy.RequiresConfirmationCard {
			t.Fatalf("unexpected Tier A refresh policy for %q: ok=%v policy=%+v", probeAction, ok, policy)
		}
	}
	for _, anotherMeOnlyRead := range []string{
		"inbox_needs_you_list",
		"wiki_preview", "wiki_graph", "wiki_annotations_list", "wiki_memory_list", "wiki_memory_get",
		"gallery_list",
		"library_docs_search", "library_storage_summary", "library_trash_list",
		"meetings_memo_get", "meetings_transcript_get",
		"meetings_preferences_get", "meetings_templates_list",
	} {
		if policy, ok := LookupActionPolicy(anotherMeOnlyRead); !ok || policy.Tier != ActionTierA || !policy.ReadOnlySweepAllowed || policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || policy.GeneralAgentAllowed || policy.RequiresConfirmationCard {
			t.Fatalf("unexpected AnotherMe-only Tier A policy for %q: ok=%v policy=%+v", anotherMeOnlyRead, ok, policy)
		}
	}
	for _, briefingPrivateRead := range []string{"briefing_context", "briefing_latest", "briefing_audio"} {
		if policy, ok := LookupActionPolicy(briefingPrivateRead); !ok || policy.Tier != ActionTierA || policy.ReadOnlySweepAllowed || policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || policy.GeneralAgentAllowed || policy.RequiresConfirmationCard {
			t.Fatalf("unexpected AnotherMe-only non-sweep Tier A policy for %q: ok=%v policy=%+v", briefingPrivateRead, ok, policy)
		}
		if !userArtifactOwnerAction(briefingPrivateRead) {
			t.Fatalf("expected %q to require userArtifactOwnerAction", briefingPrivateRead)
		}
	}
	for _, fileRead := range []string{"list_agent_files", "download_agent_file", "download_agent_document_asset", "get_agent_skill_package", "read_agent_messages", "search_agent_messages"} {
		if policy, ok := LookupActionPolicy(fileRead); !ok || policy.Tier != ActionTierLegacy || !policy.ReadOnlySweepAllowed || !policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed || policy.Stage1SensitiveWrite {
			t.Fatalf("unexpected read policy for %q: ok=%v policy=%+v", fileRead, ok, policy)
		}
	}
	if policy, ok := LookupActionPolicy("publish_agent_skill_package"); !ok || policy.Tier != ActionTierLegacy || policy.ReadOnlySweepAllowed || policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed || !policy.Stage1SensitiveWrite {
		t.Fatalf("unexpected publish_agent_skill_package policy: ok=%v policy=%+v", ok, policy)
	}
	for _, extBlocked := range []string{
		"send_direct_message",
		"create_routine", "update_routine", "delete_routine", "enable_routine", "pause_routine", "run_routine",
		"get_personal_profile", "get_personal_goals", "get_account_profile",
		"list_mcp_servers",
		"list_webhooks", "get_webhook", "list_webhook_deliveries",
		"get_look_around_config", "list_look_around_suggestions", "create_look_around_suggestion",
		"list_external_askers", "list_external_channel_bindings", "list_external_conversation_links",
		"check_task", "send_task", "stop_task", "update_task",
		"search_knowledge", "read_knowledge", "ask_user",
		"list_available_agents", "get_agent", "list_connected_apps",
	} {
		if policy, ok := LookupActionPolicy(extBlocked); !ok || policy.ExternalNonOwnerAllowed {
			t.Fatalf("%s must forbid ExternalNonOwner: ok=%v policy=%+v", extBlocked, ok, policy)
		}
	}
	for _, fileWrite := range []string{"replace_agent_document_body", "upload_agent_document_asset"} {
		if policy, ok := LookupActionPolicy(fileWrite); !ok || policy.Tier != ActionTierLegacy || policy.ReadOnlySweepAllowed || !policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed || !policy.Stage1SensitiveWrite {
			t.Fatalf("unexpected file write policy for %q: ok=%v policy=%+v", fileWrite, ok, policy)
		}
	}
	if policy, ok := LookupActionPolicy("list_tracking_items"); !ok || policy.ExternalNonOwnerAllowed {
		t.Fatalf("list_tracking_items must forbid ExternalNonOwner: ok=%v policy=%+v", ok, policy)
	}
	for _, trackWrite := range []string{"add_tracking_item", "update_tracking_item", "complete_tracking_item"} {
		if policy, ok := LookupActionPolicy(trackWrite); !ok || policy.ExternalNonOwnerAllowed || !policy.Stage1SensitiveWrite {
			t.Fatalf("%s must forbid ExternalNonOwner and enforce Stage1SensitiveWrite: ok=%v policy=%+v", trackWrite, ok, policy)
		}
	}
	for _, writeAction := range []string{
		"inbox_needs_you_snooze", "inbox_needs_you_unsnooze", "room_update", "room_archive_update", "message_pin_add", "message_pin_remove", "side_chat_create", "side_chat_update", "side_chat_recap",
		"wiki_refresh", "wiki_annotations_add", "wiki_annotations_update",
		"alchemy_tickets_generate", "alchemy_tickets_update", "alchemy_flashback_act", "alchemy_undercurrents_act",
		"briefing_tts_speak", "briefing_barge_in", "briefing_generate", "briefing_transcribe", "briefing_dj_speak",
		"gallery_hide", "gallery_restore", "gallery_restore_all",
		"library_trash_move", "library_trash_restore",
		"meetings_preferences_set", "meetings_templates_create", "meetings_templates_update",
		"meetings_templates_favorite", "meetings_series_defaults_set", "meetings_series_defaults_delete",
	} {
		if policy, ok := LookupActionPolicy(writeAction); !ok || policy.Tier != ActionTierB || policy.ReadOnlySweepAllowed || policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || policy.GeneralAgentAllowed || !policy.Stage1SensitiveWrite || policy.RequiresConfirmationCard {
			t.Fatalf("unexpected Tier B policy for %q: ok=%v policy=%+v", writeAction, ok, policy)
		}
	}
	for _, confirmAction := range []string{"room_delete", "side_chat_delete", "wiki_annotations_delete", "widgets_create", "widgets_update", "widgets_delete", "briefing_asr_action", "briefing_tts_action", "gallery_clear", "library_trash_purge", "meetings_templates_delete"} {
		if policy, ok := LookupActionPolicy(confirmAction); !ok || policy.Tier != ActionTierC || policy.ReadOnlySweepAllowed || policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || policy.GeneralAgentAllowed || !policy.Stage1SensitiveWrite || !policy.RequiresConfirmationCard {
			t.Fatalf("unexpected Tier C policy for %q: ok=%v policy=%+v", confirmAction, ok, policy)
		}
	}
	for _, crewRead := range []string{"get_crew_overview", "dry_run_crew", "resolve_crew_route"} {
		policy, ok := LookupActionPolicy(crewRead)
		if !ok || policy.Tier != ActionTierA || !policy.ReadOnlySweepAllowed || policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || policy.GeneralAgentAllowed {
			t.Fatalf("unexpected crew read policy for %q: ok=%v policy=%+v", crewRead, ok, policy)
		}
	}
	if policy, ok := LookupActionPolicy("diagnose_crew"); !ok || policy.Tier != ActionTierB || policy.ReadOnlySweepAllowed || policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || policy.GeneralAgentAllowed || !policy.Stage1SensitiveWrite {
		t.Fatalf("unexpected diagnose_crew policy: ok=%v policy=%+v", ok, policy)
	}
	if policy, ok := LookupActionPolicy("sidebar_organization_get"); !ok || policy.Tier != ActionTierA || !policy.ReadOnlySweepAllowed || !policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed {
		t.Fatalf("unexpected sidebar_organization_get policy: ok=%v policy=%+v", ok, policy)
	}
	for _, sidebarWrite := range []string{"sidebar_organization_update", "sidebar_organization_pin"} {
		if policy, ok := LookupActionPolicy(sidebarWrite); !ok || policy.Tier != ActionTierB || policy.ReadOnlySweepAllowed || policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || policy.GeneralAgentAllowed || !policy.Stage1SensitiveWrite {
			t.Fatalf("unexpected %s policy: ok=%v policy=%+v", sidebarWrite, ok, policy)
		}
	}
	if policy, ok := LookupActionPolicy("bind_external_thread"); !ok || policy.Tier != ActionTierLegacy || policy.ReadOnlySweepAllowed || policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed || !policy.Stage1SensitiveWrite || !policy.ExternalChannelWrite {
		t.Fatalf("unexpected bind_external_thread policy: ok=%v policy=%+v", ok, policy)
	}
	for _, readAction := range []string{"work_item_list", "work_item_get"} {
		policy, ok := LookupActionPolicy(readAction)
		if !ok || policy.Tier != ActionTierA || !policy.ReadOnlySweepAllowed || !policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed {
			t.Fatalf("unexpected Tier A policy for %q: ok=%v policy=%+v", readAction, ok, policy)
		}
	}
	for _, writeAction := range []string{"work_item_create", "work_item_update", "work_item_transition"} {
		policy, ok := LookupActionPolicy(writeAction)
		if !ok || policy.Tier != ActionTierLegacy || policy.ReadOnlySweepAllowed || policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed || !policy.Stage1SensitiveWrite {
			t.Fatalf("unexpected write policy for %q: ok=%v policy=%+v", writeAction, ok, policy)
		}
	}
	for _, watchAction := range []string{"watch_pr_routine", "stop_watch_pr_routine"} {
		if policy, ok := LookupActionPolicy(watchAction); !ok || policy.Tier != ActionTierLegacy || policy.ReadOnlySweepAllowed || policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed || !policy.Stage1SensitiveWrite {
			t.Fatalf("unexpected %s policy: ok=%v policy=%+v", watchAction, ok, policy)
		}
	}
	if policy, ok := LookupActionPolicy("get_routine_trigger_options"); !ok || policy.Tier != ActionTierA || !policy.ReadOnlySweepAllowed || policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed {
		t.Fatalf("unexpected get_routine_trigger_options policy: ok=%v policy=%+v", ok, policy)
	}
	if policy, ok := LookupActionPolicy("check_webhook"); !ok || policy.Tier != ActionTierA || !policy.ReadOnlySweepAllowed || policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.GeneralAgentAllowed {
		t.Fatalf("unexpected check_webhook policy: ok=%v policy=%+v", ok, policy)
	}
	if policy, ok := LookupActionPolicy("forget_memory"); !ok || policy.Tier != ActionTierB || policy.ReadOnlySweepAllowed || policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || policy.GeneralAgentAllowed || !policy.Stage1SensitiveWrite {
		t.Fatalf("unexpected forget_memory policy: ok=%v policy=%+v", ok, policy)
	}
	if policy, ok := LookupActionPolicy("get_personal_goals"); !ok || policy.Tier != ActionTierLegacy || policy.GeneralAgentAllowed || !policy.ReadOnlySweepAllowed || !policy.TaskContextAllowed || policy.Stage1SensitiveWrite {
		t.Fatalf("unexpected get_personal_goals policy: ok=%v policy=%+v", ok, policy)
	}
	if policy, ok := LookupActionPolicy("list_agent_avatars"); !ok || policy.Tier != ActionTierA || !policy.GeneralAgentAllowed || !policy.ReadOnlySweepAllowed || policy.TaskContextAllowed {
		t.Fatalf("unexpected list_agent_avatars policy: ok=%v policy=%+v", ok, policy)
	}
	if policy, ok := LookupActionPolicy("update_agent_avatar"); !ok || policy.Tier != ActionTierLegacy || !policy.GeneralAgentAllowed || policy.ReadOnlySweepAllowed || policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.Stage1SensitiveWrite {
		t.Fatalf("unexpected update_agent_avatar policy: ok=%v policy=%+v", ok, policy)
	}
	if policy, ok := LookupActionPolicy("jury_guard"); !ok || policy.Tier != ActionTierA || !policy.ReadOnlySweepAllowed || policy.ExternalNonOwnerAllowed {
		t.Fatalf("unexpected jury_guard policy: ok=%v policy=%+v", ok, policy)
	}
	for _, juryWrite := range []string{"jury_run", "jury_post_verdict"} {
		policy, ok := LookupActionPolicy(juryWrite)
		if !ok || policy.Tier != ActionTierB || policy.ReadOnlySweepAllowed || policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || policy.GeneralAgentAllowed || !policy.Stage1SensitiveWrite {
			t.Fatalf("unexpected Tier B policy for %q: ok=%v policy=%+v", juryWrite, ok, policy)
		}
	}
	for _, w1aByok := range []string{"models_byok_list", "models_byok_test"} {
		policy, ok := LookupActionPolicy(w1aByok)
		if !ok {
			t.Fatalf("missing Wave 1A BYOK action %q", w1aByok)
		}
		if policy.Tier != ActionTierA || policy.ExternalNonOwnerAllowed || policy.ReadOnlySweepAllowed ||
			policy.TaskContextAllowed || policy.GeneralAgentAllowed || policy.RequiresConfirmationCard {
			t.Fatalf("unexpected BYOK action policy for %q: %+v", w1aByok, policy)
		}
	}
	for _, forbidden := range []string{"submit_privacy_router_decision", "answer_decision"} {
		if _, ok := LookupActionPolicy(forbidden); ok {
			t.Fatalf("Hard DENY action %q must never exist in actionPolicyTable", forbidden)
		}
	}
	for _, wikiAction := range []string{"wiki_sync_export", "wiki_sync_pull", "wiki_garden_export"} {
		policy, ok := LookupActionPolicy(wikiAction)
		if !ok {
			t.Fatalf("missing wiki sync legacy action %q in actionPolicyTable", wikiAction)
		}
		if policy.Tier != ActionTierLegacy || policy.ReadOnlySweepAllowed || policy.TaskContextAllowed ||
			policy.ExternalNonOwnerAllowed || !policy.Stage1SensitiveWrite || !policy.GeneralAgentAllowed {
			t.Fatalf("unexpected policy for %q: %+v", wikiAction, policy)
		}
		if !knowledgeAction(wikiAction) {
			t.Fatalf("%q must be classified as knowledgeAction", wikiAction)
		}
		metaWithOwner := Authorization{
			Principal:  &agentcredential.Principal{AgentType: "general", UserArtifactOwnerActorID: "actor_owner"},
			PolicyMode: agentcredential.PolicyModeDefault,
		}
		if !businessCapability(metaWithOwner, wikiAction) {
			t.Fatalf("general meta with owner should be allowed %q", wikiAction)
		}
		metaNoOwner := Authorization{
			Principal:  &agentcredential.Principal{AgentType: "general"},
			PolicyMode: agentcredential.PolicyModeDefault,
		}
		if businessCapability(metaNoOwner, wikiAction) {
			t.Fatalf("general meta without owner must be denied %q", wikiAction)
		}
	}
	if policy, ok := LookupActionPolicy("wiki_propose"); !ok || policy.Tier != ActionTierLegacy || policy.ReadOnlySweepAllowed ||
		!policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || !policy.Stage1SensitiveWrite || !policy.GeneralAgentAllowed {
		t.Fatalf("unexpected wiki_propose policy: ok=%v policy=%+v", ok, policy)
	}
	if !knowledgeAction("wiki_propose") {
		t.Fatal("wiki_propose must be classified as knowledgeAction")
	}
	if !businessCapability(Authorization{
		Principal:         &agentcredential.Principal{AgentType: "general", UserArtifactOwnerActorID: "actor_owner"},
		ParticipantTaskID: "task_1",
		PolicyMode:        agentcredential.PolicyModeDefault,
	}, "wiki_propose") {
		t.Fatal("general specialist agent inside Task with bound owner must be allowed wiki_propose")
	}
	if businessCapability(Authorization{
		Principal:         &agentcredential.Principal{AgentType: "general"},
		ParticipantTaskID: "task_1",
		PolicyMode:        agentcredential.PolicyModeDefault,
	}, "wiki_propose") {
		t.Fatal("general agent without bound owner must be denied wiki_propose")
	}

	for action, policy := range all {
		if err := ValidateActionPolicy(action, policy); err != nil {
			t.Errorf("ValidateActionPolicy(%q) failed: %v", action, err)
		}
		if policy.Tier == ActionTierB || policy.Tier == ActionTierC {
			if policy.ReadOnlySweepAllowed {
				t.Errorf("%s (%s): ReadOnlySweepAllowed must be false", action, policy.Tier)
			}
			if policy.ExternalNonOwnerAllowed {
				t.Errorf("%s (%s): ExternalNonOwnerAllowed must be false", action, policy.Tier)
			}
			if policy.TaskContextAllowed {
				t.Errorf("%s (%s): TaskContextAllowed must be false", action, policy.Tier)
			}
			if !policy.Stage1SensitiveWrite {
				t.Errorf("%s (%s): Stage1SensitiveWrite must be true", action, policy.Tier)
			}
		}
		if policy.Tier == ActionTierB && policy.GeneralAgentAllowed {
			t.Errorf("%s (tier_b): GeneralAgentAllowed must be false", action)
		}
		if policy.Tier == ActionTierC && !policy.RequiresConfirmationCard {
			t.Errorf("%s (tier_c): RequiresConfirmationCard must be true", action)
		}
	}

	// Mutating the defensive copy must not affect the underlying policy table.
	all["injected_evil_action"] = ActionPolicy{
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
	}
	delete(all, "send_message")
	if _, ok := LookupActionPolicy("injected_evil_action"); ok {
		t.Fatal("mutating AllActionPolicies() copy leaked into actionPolicyTable")
	}
	if _, ok := LookupActionPolicy("send_message"); !ok {
		t.Fatal("deleting from AllActionPolicies() copy mutated actionPolicyTable")
	}
}

func TestUnregisteredActionFailsClosed(t *testing.T) {
	t.Parallel()

	const unknown = "unregistered_wave1_action"
	if _, ok := LookupActionPolicy(unknown); ok {
		t.Fatalf("LookupActionPolicy(%q) = true, want false", unknown)
	}
	if businessAction(unknown) {
		t.Fatalf("businessAction(%q) = true, want false", unknown)
	}
	if ReadOnlySweepAllowedAction(context.Background(), unknown) {
		t.Fatalf("ReadOnlySweepAllowedAction(%q) = true, want false", unknown)
	}
	if !taskContextBlocked(unknown) {
		t.Fatalf("taskContextBlocked(%q) = false, want true", unknown)
	}
	if !externalNonOwnerBlockedAction(unknown) {
		t.Fatalf("externalNonOwnerBlockedAction(%q) = false, want true", unknown)
	}
	if !stage1SensitiveWriteAction(context.Background(), unknown) {
		t.Fatalf("stage1SensitiveWriteAction(%q) = false, want true", unknown)
	}
	if _, err := authorizeAgentPrincipal(context.Background(), nil, "th_agent_any", unknown); !errors.Is(err, ErrForbidden) {
		t.Fatalf("authorizeAgentPrincipal(%q) err=%v, want ErrForbidden", unknown, err)
	}
}

func TestValidateActionPolicyRejectsWeakenedTierDefinitions(t *testing.T) {
	t.Parallel()

	validTierB := ActionPolicy{
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	}
	if err := ValidateActionPolicy("privacy_router.update_mode", validTierB); err != nil {
		t.Fatalf("valid tier_b rejected: %v", err)
	}

	validTierC := ActionPolicy{
		Tier:                     ActionTierC,
		ReadOnlySweepAllowed:     false,
		TaskContextAllowed:       false,
		ExternalNonOwnerAllowed:  false,
		GeneralAgentAllowed:      false,
		Stage1SensitiveWrite:     true,
		RequiresConfirmationCard: true,
	}
	if err := ValidateActionPolicy("host.reset_key", validTierC); err != nil {
		t.Fatalf("valid tier_c rejected: %v", err)
	}

	badCases := map[string]struct {
		action string
		policy ActionPolicy
	}{
		"empty action":           {"", validTierB},
		"surrounding whitespace": {" send_message ", validTierB},
		"unknown tier":           {"x", ActionPolicy{Tier: ActionTier("tier_z")}},
		"tier_a requires card":   {"x", ActionPolicy{Tier: ActionTierA, RequiresConfirmationCard: true}},
		"tier_b allows sweep":    {"x", func() ActionPolicy { p := validTierB; p.ReadOnlySweepAllowed = true; return p }()},
		"tier_b allows ext":      {"x", func() ActionPolicy { p := validTierB; p.ExternalNonOwnerAllowed = true; return p }()},
		"tier_b allows task":     {"x", func() ActionPolicy { p := validTierB; p.TaskContextAllowed = true; return p }()},
		"tier_b skips stage1":    {"x", func() ActionPolicy { p := validTierB; p.Stage1SensitiveWrite = false; return p }()},
		"tier_b allows general":  {"x", func() ActionPolicy { p := validTierB; p.GeneralAgentAllowed = true; return p }()},
		"tier_c allows sweep":    {"x", func() ActionPolicy { p := validTierC; p.ReadOnlySweepAllowed = true; return p }()},
		"tier_c allows ext":      {"x", func() ActionPolicy { p := validTierC; p.ExternalNonOwnerAllowed = true; return p }()},
		"tier_c allows task":     {"x", func() ActionPolicy { p := validTierC; p.TaskContextAllowed = true; return p }()},
		"tier_c skips stage1":    {"x", func() ActionPolicy { p := validTierC; p.Stage1SensitiveWrite = false; return p }()},
		"tier_c omits confirm":   {"x", func() ActionPolicy { p := validTierC; p.RequiresConfirmationCard = false; return p }()},
	}
	for name, tc := range badCases {
		t.Run(name, func(t *testing.T) {
			if err := ValidateActionPolicy(tc.action, tc.policy); !errors.Is(err, ErrForbidden) {
				t.Fatalf("ValidateActionPolicy(%s) err=%v, want ErrForbidden", name, err)
			}
		})
	}
}

func TestTierBAndTierCEnforcementRules(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	tierA := ActionPolicy{
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    false,
	}
	tierB := ActionPolicy{
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	}
	tierC := ActionPolicy{
		Tier:                     ActionTierC,
		ReadOnlySweepAllowed:     false,
		TaskContextAllowed:       false,
		ExternalNonOwnerAllowed:  false,
		GeneralAgentAllowed:      false,
		Stage1SensitiveWrite:     true,
		RequiresConfirmationCard: true,
	}
	tierCGeneralAllowed := tierC
	tierCGeneralAllowed.GeneralAgentAllowed = true

	anotherMeMeta := Authorization{
		Principal:  &agentcredential.Principal{AgentType: "anotherme", SponsorActorID: "actor_owner"},
		Target:     Target{Kind: "room", ID: "room_1"},
		RoomID:     "room_1",
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	generalMeta := Authorization{
		Principal:  &agentcredential.Principal{AgentType: "general", SponsorActorID: "actor_owner"},
		Target:     Target{Kind: "room", ID: "room_1"},
		RoomID:     "room_1",
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	sweepAuth := anotherMeMeta
	sweepAuth.PolicyMode = agentcredential.PolicyModeReadOnlySweep

	taskAuth := anotherMeMeta
	taskAuth.ParticipantTaskID = "task_1"
	taskAuth.Target = Target{Kind: "task", ID: "task_1"}

	taintedRunAuth := anotherMeMeta
	taintedRunAuth.Principal = &agentcredential.Principal{
		AgentType:      "anotherme",
		SponsorActorID: "actor_owner",
		RunToken: &agentcredential.RunTokenClaims{
			PolicyMode:       agentcredential.PolicyModeDefault,
			ExternalNonOwner: true,
		},
	}
	taintedRunAuth.ExternalAttribution = ExternalAttribution{
		ExternalNonOwner: true,
		AskerDisplayName: "External Caller",
	}

	taintedLegacyAuth := anotherMeMeta
	taintedLegacyAuth.ExternalAttribution = ExternalAttribution{
		ExternalNonOwner: true,
		AskerDisplayName: "External Caller",
	}

	// Tier A allows AnotherMe, general, read_only_sweep, Task, and external non-Owner.
	for name, auth := range map[string]Authorization{
		"anotherme": anotherMeMeta,
		"general":   generalMeta,
		"sweep":     sweepAuth,
		"task":      taskAuth,
		"tainted":   taintedRunAuth,
	} {
		if err := enforceActionPolicy(ctx, auth, "lab.read_status", tierA); err != nil {
			t.Errorf("tier_a %s rejected: %v", name, err)
		}
		if !businessCapabilityForPolicy(auth, "lab.read_status", tierA) {
			t.Errorf("tier_a %s businessCapabilityForPolicy=false, want true", name)
		}
	}

	// Tier B: AnotherMe meta succeeds; general fails with ErrForbidden;
	// read_only_sweep, alter_ego task, and external non-Owner fail with their typed errors.
	if err := enforceActionPolicy(ctx, anotherMeMeta, "privacy.update_mode", tierB); err != nil {
		t.Fatalf("tier_b anotherme meta rejected: %v", err)
	}
	if !businessCapabilityForPolicy(anotherMeMeta, "privacy.update_mode", tierB) {
		t.Fatal("tier_b anotherme meta businessCapabilityForPolicy=false, want true")
	}
	if err := enforceActionPolicy(ctx, generalMeta, "privacy.update_mode", tierB); !errors.Is(err, ErrForbidden) {
		t.Fatalf("tier_b general err=%v, want ErrForbidden", err)
	}
	if businessCapabilityForPolicy(generalMeta, "privacy.update_mode", tierB) {
		t.Fatal("tier_b general must fail businessCapabilityForPolicy")
	}
	if err := enforceActionPolicy(ctx, sweepAuth, "privacy.update_mode", tierB); !errors.Is(err, ErrReadOnlySweepForbidden) {
		t.Fatalf("tier_b sweep err=%v, want ErrReadOnlySweepForbidden", err)
	}
	if err := enforceActionPolicy(ctx, taskAuth, "privacy.update_mode", tierB); !errors.Is(err, ErrTaskContextForbidden) {
		t.Fatalf("tier_b task err=%v, want ErrTaskContextForbidden", err)
	}
	if err := enforceActionPolicy(ctx, taintedRunAuth, "privacy.update_mode", tierB); !errors.Is(err, ErrExternalNonOwnerForbidden) {
		t.Fatalf("tier_b tainted th_run err=%v, want ErrExternalNonOwnerForbidden", err)
	}
	if err := enforceActionPolicy(ctx, taintedLegacyAuth, "privacy.update_mode", tierB); !errors.Is(err, ErrExternalNonOwnerForbidden) {
		t.Fatalf("tier_b tainted legacy err=%v, want ErrExternalNonOwnerForbidden", err)
	}

	// Tier C: read_only_sweep, alter_ego task, and external non-Owner fail immediately;
	// GeneralAgentAllowed controls whether general may propose a confirmation card.
	if err := enforceActionPolicy(ctx, anotherMeMeta, "host.danger", tierC); err != nil {
		t.Fatalf("tier_c anotherme meta rejected: %v", err)
	}
	if err := enforceActionPolicy(ctx, generalMeta, "host.danger", tierC); !errors.Is(err, ErrForbidden) {
		t.Fatalf("tier_c anotherme-only general err=%v, want ErrForbidden", err)
	}
	if err := enforceActionPolicy(ctx, generalMeta, "host.danger_shared", tierCGeneralAllowed); err != nil {
		t.Fatalf("tier_c general-allowed rejected: %v", err)
	}
	if err := enforceActionPolicy(ctx, sweepAuth, "host.danger", tierC); !errors.Is(err, ErrReadOnlySweepForbidden) {
		t.Fatalf("tier_c sweep err=%v, want ErrReadOnlySweepForbidden", err)
	}
	if err := enforceActionPolicy(ctx, taskAuth, "host.danger", tierC); !errors.Is(err, ErrTaskContextForbidden) {
		t.Fatalf("tier_c task err=%v, want ErrTaskContextForbidden", err)
	}
	if err := enforceActionPolicy(ctx, taintedRunAuth, "host.danger", tierC); !errors.Is(err, ErrExternalNonOwnerForbidden) {
		t.Fatalf("tier_c tainted th_run err=%v, want ErrExternalNonOwnerForbidden", err)
	}
	if err := enforceActionPolicy(ctx, taintedLegacyAuth, "host.danger", tierC); !errors.Is(err, ErrExternalNonOwnerForbidden) {
		t.Fatalf("tier_c tainted legacy err=%v, want ErrExternalNonOwnerForbidden", err)
	}

	// Stage 1 sensitivity is automatically enforced for all Tier B and Tier C actions,
	// as well as any non-Legacy Tier A read-only action that forbids external non-Owner calls.
	if !policyStage1SensitiveWrite(ctx, "privacy.update_mode", ActionPolicy{Tier: ActionTierB}) {
		t.Fatal("Tier B must automatically enforce Stage1SensitiveWrite")
	}
	if !policyStage1SensitiveWrite(ctx, "host.danger", ActionPolicy{Tier: ActionTierC}) {
		t.Fatal("Tier C must automatically enforce Stage1SensitiveWrite")
	}
	if !policyStage1SensitiveWrite(ctx, "privacy.status", ActionPolicy{
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		Stage1SensitiveWrite:    false,
	}) {
		t.Fatal("non-Legacy Tier A with ExternalNonOwnerAllowed=false must enforce Stage1SensitiveWrite")
	}
	if policyStage1SensitiveWrite(ctx, "studio.snapshot", ActionPolicy{
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: true,
		Stage1SensitiveWrite:    false,
	}) {
		t.Fatal("non-Legacy Tier A with ExternalNonOwnerAllowed=true should not force Stage1SensitiveWrite")
	}
}

type stubPolicyTx struct {
	pgx.Tx
	queryRowFn func(ctx context.Context, sql string, args ...any) pgx.Row
}

func (s stubPolicyTx) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	return s.queryRowFn(ctx, sql, args...)
}

type stubPolicyRow struct {
	scanFn func(dest ...any) error
}

func (r stubPolicyRow) Scan(dest ...any) error {
	return r.scanFn(dest...)
}

var _ pgconn.CommandTag

func TestStage1LegacyRunBindingProtectsTierBAndTierC(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	tierB := ActionPolicy{
		Tier:                    ActionTierB,
		ReadOnlySweepAllowed:    false,
		TaskContextAllowed:      false,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     false,
		Stage1SensitiveWrite:    true,
	}
	tierC := ActionPolicy{
		Tier:                     ActionTierC,
		ReadOnlySweepAllowed:     false,
		TaskContextAllowed:       false,
		ExternalNonOwnerAllowed:  false,
		GeneralAgentAllowed:      false,
		Stage1SensitiveWrite:     true,
		RequiresConfirmationCard: true,
	}

	// Placement-bound legacy th_agent_* token without Target context must fail closed
	// for both Tier B and Tier C actions.
	noLookAroundTx := stubPolicyTx{
		queryRowFn: func(_ context.Context, _ string, _ ...any) pgx.Row {
			return stubPolicyRow{scanFn: func(_ ...any) error { return pgx.ErrNoRows }}
		},
	}
	for name, policy := range map[string]ActionPolicy{"tier_b": tierB, "tier_c": tierC} {
		auth := Authorization{
			Principal: &agentcredential.Principal{
				TenantID:       "tenant_1",
				AgentActorID:   "actor_agent_1",
				AgentType:      "anotherme",
				PlacementBound: true,
			},
			PolicyMode: agentcredential.PolicyModeDefault,
		}
		if err := enforceStage1LegacyRunBinding(ctx, noLookAroundTx, &auth, "cli.action", policy); !errors.Is(err, ErrForbidden) {
			t.Fatalf("%s placement-bound legacy token without target: err=%v, want ErrForbidden", name, err)
		}
	}

	// Non-placement-bound legacy token with omitted target must fail closed when
	// PostgreSQL reports an active tainted/restricted Run.
	restrictedTx := stubPolicyTx{
		queryRowFn: func(_ context.Context, sql string, _ ...any) pgx.Row {
			return stubPolicyRow{scanFn: func(dest ...any) error {
				if len(dest) == 1 {
					if b, ok := dest[0].(*bool); ok {
						*b = true
						return nil
					}
				}
				return pgx.ErrNoRows
			}}
		},
	}
	for name, policy := range map[string]ActionPolicy{"tier_b": tierB, "tier_c": tierC} {
		auth := Authorization{
			Principal: &agentcredential.Principal{
				TenantID:       "tenant_1",
				AgentActorID:   "actor_agent_1",
				AgentType:      "anotherme",
				PlacementBound: false,
			},
			PolicyMode: agentcredential.PolicyModeDefault,
		}
		if err := enforceStage1LegacyRunBinding(ctx, restrictedTx, &auth, "cli.action", policy); !errors.Is(err, ErrForbidden) {
			t.Fatalf("%s non-placement legacy token with active restricted run: err=%v, want ErrForbidden", name, err)
		}
	}

	// Non-Legacy sensitive Tier A action (ExternalNonOwnerAllowed=false, Stage1SensitiveWrite=false)
	// must also enforce Stage 1 legacy run binding, including explicit target without X-TeamHub-Run-Id.
	sensitiveTierA := ActionPolicy{
		Tier:                    ActionTierA,
		ReadOnlySweepAllowed:    true,
		TaskContextAllowed:      true,
		ExternalNonOwnerAllowed: false,
		GeneralAgentAllowed:     true,
		Stage1SensitiveWrite:    false,
	}
	placementTierA := Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_1",
			AgentActorID:   "actor_agent_1",
			AgentType:      "anotherme",
			PlacementBound: true,
		},
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	if err := enforceStage1LegacyRunBinding(ctx, noLookAroundTx, &placementTierA, "privacy.status", sensitiveTierA); !errors.Is(err, ErrForbidden) {
		t.Fatalf("sensitive tier_a placement-bound legacy token without target: err=%v, want ErrForbidden", err)
	}
	omittedTargetTierA := Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_1",
			AgentActorID:   "actor_agent_1",
			AgentType:      "anotherme",
			PlacementBound: false,
		},
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	if err := enforceStage1LegacyRunBinding(ctx, restrictedTx, &omittedTargetTierA, "privacy.status", sensitiveTierA); !errors.Is(err, ErrForbidden) {
		t.Fatalf("sensitive tier_a non-placement legacy token without target on active restricted run: err=%v, want ErrForbidden", err)
	}
	taintedTargetTx := stubPolicyTx{
		queryRowFn: func(_ context.Context, sql string, _ ...any) pgx.Row {
			return stubPolicyRow{scanFn: func(dest ...any) error {
				if strings.Contains(sql, "SELECT run.run_id, run.policy_mode") && len(dest) == 5 {
					*(dest[0].(*string)) = "run_tainted_1"
					*(dest[1].(*string)) = agentcredential.PolicyModeDefault
					*(dest[2].(*string)) = "meta"
					*(dest[3].(*pgtype.Text)) = pgtype.Text{}
					*(dest[4].(*[]byte)) = []byte(`{"tainted":true,"provider":"slack","asker_display_name":"Guest"}`)
					return nil
				}
				return pgx.ErrNoRows
			}}
		},
	}
	explicitTargetTierA := Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_1",
			AgentActorID:   "actor_agent_1",
			AgentType:      "anotherme",
			PlacementBound: false,
		},
		Target:     Target{Kind: "room", ID: "room_1"},
		RoomID:     "room_1",
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	if err := enforceStage1LegacyRunBinding(ctx, taintedTargetTx, &explicitTargetTierA, "privacy.status", sensitiveTierA); err != nil {
		t.Fatalf("sensitive tier_a explicit target taint load err=%v", err)
	}
	if !explicitTargetTierA.ExternalAttribution.ExternalNonOwner || explicitTargetTierA.RunID != "run_tainted_1" {
		t.Fatalf("expected active tainted run loaded on sensitive tier_a, got run=%q external=%+v", explicitTargetTierA.RunID, explicitTargetTierA.ExternalAttribution)
	}
	if err := enforceActionPolicy(ctx, explicitTargetTierA, "privacy.status", sensitiveTierA); !errors.Is(err, ErrExternalNonOwnerForbidden) {
		t.Fatalf("expected ErrExternalNonOwnerForbidden after taint load, got %v", err)
	}
}

func TestWatchPRGeneralAgentUnblockedWithStrictIsolationBoundaries(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	anotherMe := Authorization{
		Principal:  &agentcredential.Principal{AgentType: "anotherme", SponsorActorID: "actor_owner"},
		Target:     Target{Kind: "room", ID: "room_1"},
		RoomID:     "room_1",
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	general := Authorization{
		Principal:  &agentcredential.Principal{AgentType: "general", SponsorActorID: "actor_owner"},
		Target:     Target{Kind: "room", ID: "room_1"},
		RoomID:     "room_1",
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	taskCtx := general
	taskCtx.ParticipantTaskID = "task_1"
	taskCtx.Target = Target{Kind: "task", ID: "task_1"}

	tainted := general
	tainted.ExternalAttribution = ExternalAttribution{
		ExternalNonOwner: true,
		AskerDisplayName: "External Caller",
	}

	sweep := general
	sweep.PolicyMode = agentcredential.PolicyModeReadOnlySweep

	for _, action := range []string{"watch_pr_routine", "stop_watch_pr_routine"} {
		policy, ok := LookupActionPolicy(action)
		if !ok {
			t.Fatalf("missing policy for %q", action)
		}
		if err := enforceActionPolicy(ctx, anotherMe, action, policy); err != nil {
			t.Fatalf("%s: AnotherMe should be allowed, got %v", action, err)
		}
		if err := enforceActionPolicy(ctx, general, action, policy); err != nil {
			t.Fatalf("%s: General Agent should be allowed, got %v", action, err)
		}
		if err := enforceActionPolicy(ctx, taskCtx, action, policy); !errors.Is(err, ErrTaskContextForbidden) {
			t.Fatalf("%s: Task Context err=%v, want ErrTaskContextForbidden", action, err)
		}
		if err := enforceActionPolicy(ctx, tainted, action, policy); !errors.Is(err, ErrExternalNonOwnerForbidden) {
			t.Fatalf("%s: external non-Owner err=%v, want ErrExternalNonOwnerForbidden", action, err)
		}
		if err := enforceActionPolicy(ctx, sweep, action, policy); !errors.Is(err, ErrReadOnlySweepForbidden) {
			t.Fatalf("%s: read_only_sweep err=%v, want ErrReadOnlySweepForbidden", action, err)
		}
	}

	// trigger-options allows AnotherMe, General, and read_only_sweep, but blocks Task Context and external non-Owner.
	triggerPolicy, _ := LookupActionPolicy("get_routine_trigger_options")
	for name, auth := range map[string]Authorization{
		"anotherme": anotherMe,
		"general":   general,
		"sweep":     sweep,
	} {
		if err := enforceActionPolicy(ctx, auth, "get_routine_trigger_options", triggerPolicy); err != nil {
			t.Fatalf("get_routine_trigger_options (%s): unexpected err=%v", name, err)
		}
	}
	if err := enforceActionPolicy(ctx, taskCtx, "get_routine_trigger_options", triggerPolicy); !errors.Is(err, ErrTaskContextForbidden) {
		t.Fatalf("get_routine_trigger_options (task): err=%v, want ErrTaskContextForbidden", err)
	}
	if err := enforceActionPolicy(ctx, tainted, "get_routine_trigger_options", triggerPolicy); !errors.Is(err, ErrExternalNonOwnerForbidden) {
		t.Fatalf("get_routine_trigger_options (tainted): err=%v, want ErrExternalNonOwnerForbidden", err)
	}

	// check_webhook allows AnotherMe, General, and read_only_sweep, but blocks Task Context and external non-Owner.
	checkPolicy, _ := LookupActionPolicy("check_webhook")
	for name, auth := range map[string]Authorization{
		"anotherme": anotherMe,
		"general":   general,
		"sweep":     sweep,
	} {
		if err := enforceActionPolicy(ctx, auth, "check_webhook", checkPolicy); err != nil {
			t.Fatalf("check_webhook (%s): unexpected err=%v", name, err)
		}
	}
	if err := enforceActionPolicy(ctx, taskCtx, "check_webhook", checkPolicy); !errors.Is(err, ErrTaskContextForbidden) {
		t.Fatalf("check_webhook (task): err=%v, want ErrTaskContextForbidden", err)
	}
	if err := enforceActionPolicy(ctx, tainted, "check_webhook", checkPolicy); !errors.Is(err, ErrExternalNonOwnerForbidden) {
		t.Fatalf("check_webhook (tainted): err=%v, want ErrExternalNonOwnerForbidden", err)
	}
}

func TestImportAgentPackageRequiresAnotherMeAuthority(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	policy, ok := LookupActionPolicy("import_agent_package")
	if !ok {
		t.Fatal("missing import_agent_package in actionPolicyTable")
	}
	if policy.GeneralAgentAllowed || policy.TaskContextAllowed || policy.ExternalNonOwnerAllowed || policy.ReadOnlySweepAllowed || !policy.Stage1SensitiveWrite {
		t.Fatalf("unexpected import_agent_package policy: %+v", policy)
	}

	anotherMeMeta := Authorization{
		Principal:  &agentcredential.Principal{AgentType: "anotherme", SponsorActorID: "actor_owner"},
		Target:     Target{Kind: "room", ID: "room_1"},
		RoomID:     "room_1",
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	generalMeta := Authorization{
		Principal:  &agentcredential.Principal{AgentType: "general", SponsorActorID: "actor_owner"},
		Target:     Target{Kind: "room", ID: "room_1"},
		RoomID:     "room_1",
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	anotherMeTask := anotherMeMeta
	anotherMeTask.ParticipantTaskID = "task_1"
	anotherMeTask.Target = Target{Kind: "task", ID: "task_1"}

	anotherMeSweep := anotherMeMeta
	anotherMeSweep.PolicyMode = agentcredential.PolicyModeReadOnlySweep

	anotherMeExternal := anotherMeMeta
	anotherMeExternal.ExternalAttribution = ExternalAttribution{ExternalNonOwner: true, AskerDisplayName: "External"}

	if err := enforceActionPolicy(ctx, anotherMeMeta, "import_agent_package", policy); err != nil {
		t.Fatalf("AnotherMe meta should be allowed import_agent_package, got %v", err)
	}
	if !businessCapability(anotherMeMeta, "import_agent_package") {
		t.Fatal("AnotherMe meta should satisfy businessCapability(import_agent_package)")
	}

	if err := enforceActionPolicy(ctx, generalMeta, "import_agent_package", policy); !errors.Is(err, ErrForbidden) {
		t.Fatalf("General Agent err=%v, want ErrForbidden", err)
	}
	if businessCapability(generalMeta, "import_agent_package") {
		t.Fatal("General Agent must not satisfy businessCapability(import_agent_package)")
	}
	if err := enforceActionPolicy(ctx, anotherMeTask, "import_agent_package", policy); !errors.Is(err, ErrTaskContextForbidden) {
		t.Fatalf("Task context err=%v, want ErrTaskContextForbidden", err)
	}
	if err := enforceActionPolicy(ctx, anotherMeSweep, "import_agent_package", policy); !errors.Is(err, ErrReadOnlySweepForbidden) {
		t.Fatalf("Read-only sweep err=%v, want ErrReadOnlySweepForbidden", err)
	}
	if err := enforceActionPolicy(ctx, anotherMeExternal, "import_agent_package", policy); !errors.Is(err, ErrExternalNonOwnerForbidden) {
		t.Fatalf("External non-Owner err=%v, want ErrExternalNonOwnerForbidden", err)
	}
}

func TestPersonalArtifactOwnerIsolationAndExternalNonOwnerGates(t *testing.T) {
	t.Parallel()

	ctx := context.Background()

	// All 11 PR #1229 Wiki/Memory actions must be classified as knowledgeAction (#1274).
	pr1229WikiActions := []string{
		"wiki_status", "wiki_refresh", "wiki_preview", "wiki_graph", "wiki_related",
		"wiki_annotations_list", "wiki_annotations_add", "wiki_annotations_update", "wiki_annotations_delete",
		"wiki_memory_list", "wiki_memory_get",
	}
	for _, action := range pr1229WikiActions {
		if !knowledgeAction(action) {
			t.Errorf("%q must be classified as knowledgeAction", action)
		}
		if !userArtifactOwnerAction(action) {
			t.Errorf("%q must be classified as userArtifactOwnerAction", action)
		}
	}

	// Unbound General Agent (UserArtifactOwnerActorID == "") must be rejected across
	// every personal artifact action (#1274).
	unboundGeneral := Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_1",
			AgentActorID:   "actor_gen_unbound",
			AgentType:      "general",
			SponsorActorID: "actor_admin",
		},
		Target:     Target{Kind: "room", ID: "room_1"},
		RoomID:     "room_1",
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	// Cross-human conflict (SponsorActorID != UserArtifactOwnerActorID) must fail closed (#1274).
	crossHumanConflict := Authorization{
		Principal: &agentcredential.Principal{
			TenantID:                 "tenant_1",
			AgentActorID:             "actor_bob_anotherme",
			AgentType:                "anotherme",
			UserArtifactOwnerActorID: "actor_bob",
			SponsorActorID:           "actor_admin",
		},
		Target:     Target{Kind: "room", ID: "room_1"},
		RoomID:     "room_1",
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	// Legitimately bound General Agent and AnotherMe must succeed on their allowed actions.
	boundGeneral := Authorization{
		Principal: &agentcredential.Principal{
			TenantID:                 "tenant_1",
			AgentActorID:             "actor_gen_bound",
			AgentType:                "general",
			UserArtifactOwnerActorID: "actor_alice",
			SponsorActorID:           "actor_alice",
		},
		Target:     Target{Kind: "room", ID: "room_1"},
		RoomID:     "room_1",
		PolicyMode: agentcredential.PolicyModeDefault,
	}
	boundAnotherMe := Authorization{
		Principal: &agentcredential.Principal{
			TenantID:                 "tenant_1",
			AgentActorID:             "actor_bob_anotherme",
			AgentType:                "anotherme",
			UserArtifactOwnerActorID: "actor_bob",
			SponsorActorID:           "actor_bob",
		},
		Target:     Target{Kind: "room", ID: "room_1"},
		RoomID:     "room_1",
		PolicyMode: agentcredential.PolicyModeDefault,
	}

	personalActions := []string{
		"wiki_status", "wiki_refresh", "wiki_preview", "wiki_graph", "wiki_related",
		"wiki_annotations_list", "wiki_annotations_add", "wiki_annotations_update", "wiki_annotations_delete",
		"wiki_memory_list", "wiki_memory_get",
		"alchemy_status", "alchemy_tickets_generate", "alchemy_tickets_update", "alchemy_flashback_act", "alchemy_undercurrents_act",
		"studio_snapshot", "studio_timelapse",
		"widgets_list", "widgets_create", "widgets_update", "widgets_delete",
		"inbox_needs_you_list", "inbox_needs_you_snooze", "inbox_needs_you_unsnooze",
		"gallery_list", "gallery_hide", "gallery_restore", "gallery_restore_all", "gallery_clear",
		"library_docs_search", "library_storage_summary", "library_trash_list",
		"library_trash_move", "library_trash_restore",
		"meetings_preferences_set", "meetings_templates_create", "meetings_templates_update",
		"meetings_templates_favorite", "meetings_series_defaults_set", "meetings_series_defaults_delete", "library_trash_purge",
		"meetings_memo_get", "meetings_memo_set", "meetings_transcript_get", "meetings_transcript_edit",
		"meetings_speaker_set", "meetings_speaker_delete", "meetings_hide",
		"meetings_preferences_get", "meetings_preferences_set",
		"meetings_templates_list", "meetings_templates_create", "meetings_templates_update",
		"meetings_templates_delete", "meetings_templates_favorite",
		"meetings_series_defaults_set", "meetings_series_defaults_delete",
	}
	for _, action := range personalActions {
		policy, ok := LookupActionPolicy(action)
		if !ok {
			t.Fatalf("missing policy for %q", action)
		}
		if businessCapabilityForPolicy(unboundGeneral, action, policy) {
			t.Errorf("unbound general agent must fail businessCapabilityForPolicy(%q)", action)
		}
		if businessCapabilityForPolicy(crossHumanConflict, action, policy) {
			t.Errorf("cross-human owner mismatch must fail businessCapabilityForPolicy(%q)", action)
		}
		if !businessCapabilityForPolicy(boundAnotherMe, action, policy) {
			t.Errorf("bound anotherme must pass businessCapabilityForPolicy(%q)", action)
		}
	}
	for _, boundGeneralRead := range []string{"wiki_status", "wiki_related", "alchemy_status", "studio_snapshot", "studio_timelapse", "widgets_list"} {
		policy, _ := LookupActionPolicy(boundGeneralRead)
		if !businessCapabilityForPolicy(boundGeneral, boundGeneralRead, policy) {
			t.Errorf("bound general agent should pass businessCapabilityForPolicy(%q)", boundGeneralRead)
		}
	}

	// ExternalNonOwner must be blocked on all 5 Agent CLI file/asset actions and
	// all 4 tracking-items actions (#1317).
	tainted := boundAnotherMe
	tainted.ExternalAttribution = ExternalAttribution{ExternalNonOwner: true, AskerDisplayName: "External Guest"}
	for _, action := range []string{
		"list_agent_files", "download_agent_file", "download_agent_document_asset",
		"replace_agent_document_body", "upload_agent_document_asset",
		"list_tracking_items", "add_tracking_item", "update_tracking_item", "complete_tracking_item",
	} {
		policy, ok := LookupActionPolicy(action)
		if !ok {
			t.Fatalf("missing policy for %q", action)
		}
		if err := enforceActionPolicy(ctx, tainted, action, policy); !errors.Is(err, ErrExternalNonOwnerForbidden) {
			t.Errorf("%s in ExternalNonOwner context: err=%v, want ErrExternalNonOwnerForbidden", action, err)
		}
		if err := enforceActionPolicy(ctx, boundAnotherMe, action, policy); err != nil {
			t.Errorf("%s in clean AnotherMe context: unexpected err=%v", action, err)
		}
		if !businessCapabilityForPolicy(boundAnotherMe, action, policy) {
			t.Errorf("%s in clean AnotherMe context: businessCapabilityForPolicy=false", action)
		}
	}

	// Read-only sweep must allow file reads and block file writes (#1317).
	sweep := boundAnotherMe
	sweep.PolicyMode = agentcredential.PolicyModeReadOnlySweep
	for _, readAct := range []string{"list_agent_files", "download_agent_file", "download_agent_document_asset"} {
		policy, _ := LookupActionPolicy(readAct)
		if err := enforceActionPolicy(ctx, sweep, readAct, policy); err != nil {
			t.Errorf("%s in read_only_sweep: unexpected err=%v", readAct, err)
		}
	}
	for _, writeAct := range []string{"replace_agent_document_body", "upload_agent_document_asset"} {
		policy, _ := LookupActionPolicy(writeAct)
		if err := enforceActionPolicy(ctx, sweep, writeAct, policy); !errors.Is(err, ErrReadOnlySweepForbidden) {
			t.Errorf("%s in read_only_sweep: err=%v, want ErrReadOnlySweepForbidden", writeAct, err)
		}
	}
}
