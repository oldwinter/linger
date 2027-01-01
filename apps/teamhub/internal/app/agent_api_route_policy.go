package app

import (
	"net/http"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
)

// agentAPIRoutePolicy binds one mounted /api/agent/v1/* HTTP route to its
// authoritative agentauth.ActionPolicy action so read_only_sweep middleware
// enforcement is derived from the same source of truth as handler
// authorization rather than maintained in a parallel manual switch.
type agentAPIRoutePolicy struct {
	// Action names the primary key in agentauth.actionPolicyTable authorized by
	// this route's handler. It is empty only for routes authenticated outside
	// actionPolicyTable (collaboration context reads, Run Token communication
	// grants, or daemon-only internal screenshot upload).
	Action string
	// ReadOnlySweepOverride, when non-nil, overrides the derived
	// policy.ReadOnlySweepAllowed decision for the narrow audited set of routes
	// whose middleware eligibility intentionally differs from Action.
	ReadOnlySweepOverride *bool
	// OverrideReason explains why ReadOnlySweepOverride is set or Action is
	// empty. Tests require a non-empty reason on every override or actionless
	// route.
	OverrideReason string
}

var (
	sweepOverrideAllow = true
	sweepOverrideDeny  = false
)

func actionRoutePolicy(action string) agentAPIRoutePolicy {
	return agentAPIRoutePolicy{Action: action}
}

func sweepDeniedActionRoutePolicy(action, reason string) agentAPIRoutePolicy {
	return agentAPIRoutePolicy{
		Action:                action,
		ReadOnlySweepOverride: &sweepOverrideDeny,
		OverrideReason:        reason,
	}
}

func sweepAllowedOverrideRoutePolicy(action, reason string) agentAPIRoutePolicy {
	return agentAPIRoutePolicy{
		Action:                action,
		ReadOnlySweepOverride: &sweepOverrideAllow,
		OverrideReason:        reason,
	}
}

func nonActionDeniedRoutePolicy(reason string) agentAPIRoutePolicy {
	return agentAPIRoutePolicy{
		ReadOnlySweepOverride: &sweepOverrideDeny,
		OverrideReason:        reason,
	}
}

// agentAPIRoutePolicyTable is the complete route-to-action registry covering
// every route mounted by agentAPIRoutes(), agentFileRoutes(), and
// localMediaAgentRoutes(). Unit tests assert a strict bijection between this
// table and all mounted /api/agent/v1/* routes.
var agentAPIRoutePolicyTable = map[string]agentAPIRoutePolicy{
	// Account & Personal Profile.
	http.MethodPost + " /api/agent/v1/account-profile/query":      actionRoutePolicy("get_account_profile"),
	http.MethodPost + " /api/agent/v1/account-profile/updates":    actionRoutePolicy("update_account_profile"),
	http.MethodPost + " /api/agent/v1/personal-profile/query":     actionRoutePolicy("get_personal_profile"),
	http.MethodPost + " /api/agent/v1/personal-profile/builds":    actionRoutePolicy("start_personal_profile_build"),
	http.MethodPost + " /api/agent/v1/personal-profile/revisions": actionRoutePolicy("write_personal_profile"),
	http.MethodPost + " /api/agent/v1/personal-pulse/goals/query": actionRoutePolicy("get_personal_goals"),

	// Agent registry, templates, packages, and avatars.
	http.MethodPost + " /api/agent/v1/agents":                actionRoutePolicy("create_agent"),
	http.MethodPost + " /api/agent/v1/agents/dispatch":       actionRoutePolicy("dispatch_agent"),
	http.MethodPost + " /api/agent/v1/agents/get":            actionRoutePolicy("get_agent"),
	http.MethodPost + " /api/agent/v1/agents/templates":      actionRoutePolicy("list_agent_templates"),
	http.MethodPost + " /api/agent/v1/agents/package/export": actionRoutePolicy("export_agent_package"),
	http.MethodPost + " /api/agent/v1/agents/package/import": actionRoutePolicy("import_agent_package"),
	http.MethodPost + " /api/agent/v1/agents/updates":        actionRoutePolicy("update_agent"),
	http.MethodPost + " /api/agent/v1/agents/avatars/query":  actionRoutePolicy("list_agent_avatars"),
	http.MethodPost + " /api/agent/v1/agents/avatar":         actionRoutePolicy("update_agent_avatar"),
	http.MethodPost + " /api/agent/v1/available-agents":      actionRoutePolicy("list_available_agents"),

	// Connected apps & connectors.
	http.MethodPost + " /api/agent/v1/apps/account":                sweepDeniedActionRoutePolicy("list_connected_apps", "resolveConnectorAccount may post ConnectionAuth or ProviderKey decision cards"),
	http.MethodPost + " /api/agent/v1/apps/confirmations/withdraw": actionRoutePolicy("execute_app_tool"),
	http.MethodPost + " /api/agent/v1/apps/auto-reminders/list":    actionRoutePolicy("manage_auto_reminders"),
	http.MethodPost + " /api/agent/v1/apps/auto-reminders/set":     actionRoutePolicy("manage_auto_reminders"),
	http.MethodPost + " /api/agent/v1/apps/connections":            actionRoutePolicy("list_connected_apps"),
	http.MethodPost + " /api/agent/v1/apps/files/upload-request":   actionRoutePolicy("execute_app_tool"),
	http.MethodPost + " /api/agent/v1/apps/gmail/canvas-draft":     actionRoutePolicy("execute_app_tool"),
	http.MethodPost + " /api/agent/v1/apps/mail-body":              sweepDeniedActionRoutePolicy("list_connected_apps", "mail-body markdown conversion is a write-preparation helper unused in read_only_sweep"),
	http.MethodPost + " /api/agent/v1/apps/notion-body":            sweepDeniedActionRoutePolicy("list_connected_apps", "notion-body markdown conversion is a write-preparation helper unused in read_only_sweep"),
	http.MethodPost + " /api/agent/v1/apps/tools/bind":             actionRoutePolicy("execute_app_tool"),
	http.MethodPost + " /api/agent/v1/apps/tools/execute":          actionRoutePolicy("execute_app_tool"),
	http.MethodPost + " /api/agent/v1/apps/tools/search":           actionRoutePolicy("search_app_tools"),

	// Computer, browser, Herdr, OCR, and Local Media.
	http.MethodPost + " /api/agent/v1/computer/browser-connection":               actionRoutePolicy("request_browser_connection"),
	http.MethodPost + " /api/agent/v1/computer/secure-form":                      actionRoutePolicy("request_secure_form"),
	http.MethodPost + " /api/agent/v1/computer/herdr/ask":                        actionRoutePolicy("ask_herdr_pane"),
	http.MethodPost + " /api/agent/v1/computer/herdr-core/ask":                   actionRoutePolicy("ask_herdr_core_terminal"),
	http.MethodPost + " /api/agent/v1/computer/herdr-core/call":                  sweepAllowedOverrideRoutePolicy("call_herdr_core", "callAgentHerdrCore enforces agentauth.IsReadOnlyHerdrCoreTool on the decoded tool_name"),
	http.MethodPost + " /api/agent/v1/computer/permissions/request":              actionRoutePolicy("request_computer_permission"),
	http.MethodPost + " /api/agent/v1/computer/permissions/status":               actionRoutePolicy("read_computer_permissions"),
	http.MethodPost + " /api/agent/v1/computer/progress-screenshot":              nonActionDeniedRoutePolicy("daemon-only progress screenshot upload; mutating upload forbidden in read_only_sweep"),
	http.MethodPost + " /api/agent/v1/computer/local-ocr":                        actionRoutePolicy("run_local_ocr"),
	http.MethodPost + " /api/agent/v1/computer/local-media/models":               actionRoutePolicy("generate_local_media"),
	http.MethodPost + " /api/agent/v1/computer/local-media/images/generations":   actionRoutePolicy("generate_local_media"),
	http.MethodPost + " /api/agent/v1/computer/local-media/videos/generations":   actionRoutePolicy("generate_local_media"),
	http.MethodPost + " /api/agent/v1/computer/local-media/jobs/:jobId":          actionRoutePolicy("generate_local_media"),
	http.MethodGet + " /api/agent/v1/computer/local-media/artifacts/:artifactId": actionRoutePolicy("generate_local_media"),

	// Crew diagnosis & routing.
	http.MethodGet + " /api/agent/v1/crew/overview":  actionRoutePolicy("get_crew_overview"),
	http.MethodPost + " /api/agent/v1/crew/diagnose": actionRoutePolicy("diagnose_crew"),
	http.MethodPost + " /api/agent/v1/crew/dry-run":  actionRoutePolicy("dry_run_crew"),
	http.MethodPost + " /api/agent/v1/crew/resolve":  actionRoutePolicy("resolve_crew_route"),

	// Rooms, messaging, documents, and files.
	http.MethodPost + " /api/agent/v1/creation-approval-requests":               actionRoutePolicy("create_room"),
	http.MethodPost + " /api/agent/v1/direct-messages":                          actionRoutePolicy("send_direct_message"),
	http.MethodPost + " /api/agent/v1/document-comments/replies":                actionRoutePolicy("reply_document_comment"),
	http.MethodPost + " /api/agent/v1/document-comments/text-replacements":      actionRoutePolicy("replace_document_comment_text"),
	http.MethodPost + " /api/agent/v1/document-comments/thread":                 actionRoutePolicy("get_document_comment_thread"),
	http.MethodPost + " /api/agent/v1/document-semantic-mutations":              actionRoutePolicy("apply_document_semantic_mutation"),
	http.MethodPost + " /api/agent/v1/documents":                                actionRoutePolicy("create_document"),
	http.MethodPost + " /api/agent/v1/emoji-reactions":                          actionRoutePolicy("send_emoji"),
	http.MethodPost + " /api/agent/v1/run-communication":                        nonActionDeniedRoutePolicy("authenticated via X-TeamHub-Run-Grant; write-only communication channel forbidden in read_only_sweep"),
	http.MethodPost + " /api/agent/v1/messages/commit":                          actionRoutePolicy("send_message"),
	http.MethodPost + " /api/agent/v1/messages/read":                            actionRoutePolicy("read_agent_messages"),
	http.MethodPost + " /api/agent/v1/messages/search":                          actionRoutePolicy("search_agent_messages"),
	http.MethodPost + " /api/agent/v1/presentation-sequences":                   actionRoutePolicy("send_message_sequence"),
	http.MethodPost + " /api/agent/v1/room-handoffs":                            actionRoutePolicy("hand_off_to_room"),
	http.MethodPost + " /api/agent/v1/room-members/add":                         actionRoutePolicy("add_room_member"),
	http.MethodPost + " /api/agent/v1/room-members/query":                       sweepAllowedOverrideRoutePolicy("", "read-only Room membership query authenticated via collaboration.AgentRoomMembers"),
	http.MethodPost + " /api/agent/v1/team-md":                                  actionRoutePolicy("create_team_md"),
	http.MethodPost + " /api/agent/v1/team-md/query":                            sweepAllowedOverrideRoutePolicy("", "read-only TEAM.md query authenticated via collaboration.AgentTeamMd"),
	http.MethodPost + " /api/agent/v1/user-questions":                           actionRoutePolicy("ask_user"),
	http.MethodGet + " /api/agent/v1/files":                                     actionRoutePolicy("list_agent_files"),
	http.MethodPost + " /api/agent/v1/files/:documentId/assets":                 actionRoutePolicy("upload_agent_document_asset"),
	http.MethodGet + " /api/agent/v1/files/:documentId/assets/:assetId/content": actionRoutePolicy("download_agent_document_asset"),
	http.MethodPost + " /api/agent/v1/files/:documentId/body":                   actionRoutePolicy("replace_agent_document_body"),
	http.MethodGet + " /api/agent/v1/files/:documentId/content":                 actionRoutePolicy("download_agent_file"),

	// Knowledge, meetings, memory, and tracking items.
	http.MethodPost + " /api/agent/v1/knowledge/read":                               actionRoutePolicy("read_knowledge"),
	http.MethodPost + " /api/agent/v1/knowledge/search":                             actionRoutePolicy("search_knowledge"),
	http.MethodPost + " /api/agent/v1/meetings/list":                                actionRoutePolicy("list_meetings"),
	http.MethodPost + " /api/agent/v1/meetings/regenerate":                          actionRoutePolicy("regenerate_meeting_summary"),
	http.MethodGet + " /api/agent/v1/meetings/memo":                                 actionRoutePolicy("meetings_memo_get"),
	http.MethodPost + " /api/agent/v1/meetings/memo":                                actionRoutePolicy("meetings_memo_set"),
	http.MethodGet + " /api/agent/v1/meetings/transcript":                           actionRoutePolicy("meetings_transcript_get"),
	http.MethodPost + " /api/agent/v1/meetings/transcript/edits":                    actionRoutePolicy("meetings_transcript_edit"),
	http.MethodPost + " /api/agent/v1/meetings/speakers/set":                        actionRoutePolicy("meetings_speaker_set"),
	http.MethodPost + " /api/agent/v1/meetings/speakers/delete":                     actionRoutePolicy("meetings_speaker_delete"),
	http.MethodPost + " /api/agent/v1/meetings/hide":                                actionRoutePolicy("meetings_hide"),
	http.MethodGet + " /api/agent/v1/meetings/preferences":                          actionRoutePolicy("meetings_preferences_get"),
	http.MethodPut + " /api/agent/v1/meetings/preferences":                          actionRoutePolicy("meetings_preferences_set"),
	http.MethodGet + " /api/agent/v1/meetings/templates":                            actionRoutePolicy("meetings_templates_list"),
	http.MethodPost + " /api/agent/v1/meetings/templates":                           actionRoutePolicy("meetings_templates_create"),
	http.MethodPatch + " /api/agent/v1/meetings/templates/:templateId":              actionRoutePolicy("meetings_templates_update"),
	http.MethodDelete + " /api/agent/v1/meetings/templates/:templateId":             actionRoutePolicy("meetings_templates_delete"),
	http.MethodPut + " /api/agent/v1/meetings/templates/:templateId/favorite":       actionRoutePolicy("meetings_templates_favorite"),
	http.MethodPut + " /api/agent/v1/meetings/series-defaults/:calendarSeriesId":    actionRoutePolicy("meetings_series_defaults_set"),
	http.MethodDelete + " /api/agent/v1/meetings/series-defaults/:calendarSeriesId": actionRoutePolicy("meetings_series_defaults_delete"),
	http.MethodPost + " /api/agent/v1/memory/forget":                                actionRoutePolicy("forget_memory"),
	http.MethodPost + " /api/agent/v1/memory/tidy":                                  actionRoutePolicy("tidy_memory"),
	http.MethodPost + " /api/agent/v1/tracking-items/add":                           actionRoutePolicy("add_tracking_item"),
	http.MethodPost + " /api/agent/v1/tracking-items/done":                          actionRoutePolicy("complete_tracking_item"),
	http.MethodPost + " /api/agent/v1/tracking-items/list":                          actionRoutePolicy("list_tracking_items"),
	http.MethodPost + " /api/agent/v1/tracking-items/update":                        actionRoutePolicy("update_tracking_item"),

	// Routines & automations.
	http.MethodPost + " /api/agent/v1/routines":                     actionRoutePolicy("create_routine"),
	http.MethodPost + " /api/agent/v1/routines/deletion":            actionRoutePolicy("delete_routine"),
	http.MethodPost + " /api/agent/v1/routines/enable":              actionRoutePolicy("enable_routine"),
	http.MethodPost + " /api/agent/v1/routines/get":                 actionRoutePolicy("list_routines"),
	http.MethodPost + " /api/agent/v1/routines/pause":               actionRoutePolicy("pause_routine"),
	http.MethodPost + " /api/agent/v1/routines/query":               actionRoutePolicy("list_routines"),
	http.MethodPost + " /api/agent/v1/routines/run":                 actionRoutePolicy("run_routine"),
	http.MethodPost + " /api/agent/v1/routines/runs/cancel":         actionRoutePolicy("cancel_routine_run"),
	http.MethodPost + " /api/agent/v1/routines/runs/query":          actionRoutePolicy("list_routine_runs"),
	http.MethodPost + " /api/agent/v1/routines/runs/source-failure": actionRoutePolicy("report_routine_source_failure"),
	http.MethodGet + " /api/agent/v1/routines/trigger-options":      actionRoutePolicy("get_routine_trigger_options"),
	http.MethodPost + " /api/agent/v1/routines/updates":             actionRoutePolicy("update_routine"),
	http.MethodPost + " /api/agent/v1/routines/watch-pr":            actionRoutePolicy("watch_pr_routine"),
	http.MethodPost + " /api/agent/v1/routines/watch-pr/stop":       actionRoutePolicy("stop_watch_pr_routine"),

	// Skill packages & delegated tasks.
	http.MethodPost + " /api/agent/v1/skills/packages":            actionRoutePolicy("publish_agent_skill_package"),
	http.MethodGet + " /api/agent/v1/skills/packages/:manifestId": actionRoutePolicy("get_agent_skill_package"),
	http.MethodPost + " /api/agent/v1/tasks":                      actionRoutePolicy("create_task"),
	http.MethodPost + " /api/agent/v1/tasks/check":                actionRoutePolicy("check_task"),
	http.MethodPost + " /api/agent/v1/tasks/send":                 actionRoutePolicy("send_task"),
	http.MethodPost + " /api/agent/v1/tasks/stop":                 actionRoutePolicy("stop_task"),
	http.MethodPost + " /api/agent/v1/tasks/update":               actionRoutePolicy("update_task"),

	// Proactive mandates & subscriptions.
	http.MethodPost + " /api/agent/v1/proactive/shadow-divergences": actionRoutePolicy("record_shadow_divergence"),
	http.MethodPost + " /api/agent/v1/proactive/acts":               actionRoutePolicy("act_under_mandate"),
	http.MethodPost + " /api/agent/v1/proactive/subscriptions/list": actionRoutePolicy("list_proactive_subscriptions"),
	http.MethodPost + " /api/agent/v1/proactive/subscriptions/drop": actionRoutePolicy("drop_proactive_subscription"),

	// Web search & site authorization.
	http.MethodPost + " /api/agent/v1/web/backends/query":            actionRoutePolicy("web_search"),
	http.MethodPost + " /api/agent/v1/web/connect":                   sweepDeniedActionRoutePolicy("web_search", "connectAgentWebBackend posts a SearchKey decision card and forbids read_only_sweep"),
	http.MethodPost + " /api/agent/v1/web/open":                      actionRoutePolicy("web_search"),
	http.MethodPost + " /api/agent/v1/web/search":                    actionRoutePolicy("web_search"),
	http.MethodPost + " /api/agent/v1/web/site-authorizations/check": actionRoutePolicy("check_web_site_authorization"),
	http.MethodPost + " /api/agent/v1/web/site-receipts":             actionRoutePolicy("record_web_site_receipt"),
	http.MethodPost + " /api/agent/v1/web/local-search/config":       actionRoutePolicy("update_web_local_search"),
	http.MethodPost + " /api/agent/v1/web/search-notices":            actionRoutePolicy("record_web_search_notice"),

	// Webhooks.
	http.MethodPost + " /api/agent/v1/webhooks":               actionRoutePolicy("create_webhook"),
	http.MethodPost + " /api/agent/v1/webhooks/query":         actionRoutePolicy("list_webhooks"),
	http.MethodPost + " /api/agent/v1/webhooks/get":           actionRoutePolicy("get_webhook"),
	http.MethodPost + " /api/agent/v1/webhooks/updates":       actionRoutePolicy("update_webhook"),
	http.MethodPost + " /api/agent/v1/webhooks/rotate-secret": actionRoutePolicy("rotate_webhook_secret"),
	http.MethodPost + " /api/agent/v1/webhooks/deletion":      actionRoutePolicy("delete_webhook"),
	http.MethodPost + " /api/agent/v1/webhooks/deliveries":    actionRoutePolicy("list_webhook_deliveries"),
	http.MethodPost + " /api/agent/v1/webhooks/check":         actionRoutePolicy("check_webhook"),

	// Wiki sync, proposals, MCP, Look Around, and External Channels.
	http.MethodPost + " /api/agent/v1/wiki/pages/export":                        actionRoutePolicy("wiki_sync_export"),
	http.MethodPost + " /api/agent/v1/wiki/pages/pull-corrections":              actionRoutePolicy("wiki_sync_pull"),
	http.MethodPost + " /api/agent/v1/wiki/garden/export":                       actionRoutePolicy("wiki_garden_export"),
	http.MethodPost + " /api/agent/v1/wiki/proposals":                           actionRoutePolicy("wiki_propose"),
	http.MethodGet + " /api/agent/v1/mcp-servers":                               actionRoutePolicy("list_mcp_servers"),
	http.MethodGet + " /api/agent/v1/look-around/config":                        actionRoutePolicy("get_look_around_config"),
	http.MethodPatch + " /api/agent/v1/look-around/config":                      actionRoutePolicy("update_look_around_config"),
	http.MethodPost + " /api/agent/v1/look-around/run":                          actionRoutePolicy("trigger_look_around_run"),
	http.MethodGet + " /api/agent/v1/look-around/suggestions":                   actionRoutePolicy("list_look_around_suggestions"),
	http.MethodPost + " /api/agent/v1/look-around/suggestions":                  actionRoutePolicy("create_look_around_suggestion"),
	http.MethodPost + " /api/agent/v1/external-channels/askers/query":           actionRoutePolicy("list_external_askers"),
	http.MethodPost + " /api/agent/v1/external-channels/askers/allow":           actionRoutePolicy("allow_external_asker"),
	http.MethodPost + " /api/agent/v1/external-channels/askers/revoke":          actionRoutePolicy("revoke_external_asker"),
	http.MethodPost + " /api/agent/v1/external-channels/bindings/query":         actionRoutePolicy("list_external_channel_bindings"),
	http.MethodPost + " /api/agent/v1/external-channels/bindings":               actionRoutePolicy("upsert_external_channel_binding"),
	http.MethodPost + " /api/agent/v1/external-channels/bindings/deletion":      actionRoutePolicy("delete_external_channel_binding"),
	http.MethodPost + " /api/agent/v1/external-channels/threads/query":          actionRoutePolicy("list_external_conversation_links"),
	http.MethodPost + " /api/agent/v1/external-channels/threads/leave":          actionRoutePolicy("leave_external_thread"),
	http.MethodPost + " /api/agent/v1/external-channels/threads/bind-work-item": actionRoutePolicy("bind_external_thread"),
	http.MethodPost + " /api/agent/v1/external-channels/replies/prepare":        actionRoutePolicy("prepare_external_reply"),

	// Privacy Airlock & Hybrid Router.
	http.MethodGet + " /api/agent/v1/privacy/status":                  actionRoutePolicy("privacy_status"),
	http.MethodGet + " /api/agent/v1/privacy/savings":                 actionRoutePolicy("privacy_savings"),
	http.MethodPut + " /api/agent/v1/privacy/savings/reference-model": actionRoutePolicy("privacy_savings_set_reference"),
	http.MethodPost + " /api/agent/v1/privacy/policy":                 actionRoutePolicy("privacy_policy_set"),
	http.MethodPost + " /api/agent/v1/privacy/glossary/add":           actionRoutePolicy("privacy_glossary_add"),
	http.MethodPost + " /api/agent/v1/privacy/glossary/remove":        actionRoutePolicy("privacy_glossary_remove"),
	http.MethodPost + " /api/agent/v1/privacy/glossary/clear":         actionRoutePolicy("privacy_glossary_clear"),
	http.MethodPost + " /api/agent/v1/privacy/vault/clear":            actionRoutePolicy("privacy_vault_clear"),

	// Local Models, Mirror, Kit, Source Switch, BYOK, Magpie, Accel, Multimodal, and Custom.
	http.MethodGet + " /api/agent/v1/models/status":              actionRoutePolicy("models_status"),
	http.MethodGet + " /api/agent/v1/models/list":                actionRoutePolicy("models_list"),
	http.MethodPost + " /api/agent/v1/models/refresh":            actionRoutePolicy("models_refresh"),
	http.MethodPost + " /api/agent/v1/models/load":               actionRoutePolicy("models_load"),
	http.MethodPost + " /api/agent/v1/models/unload":             actionRoutePolicy("models_unload"),
	http.MethodPost + " /api/agent/v1/models/cancel":             actionRoutePolicy("models_cancel"),
	http.MethodPost + " /api/agent/v1/models/download":           actionRoutePolicy("models_download"),
	http.MethodPost + " /api/agent/v1/models/remove":             actionRoutePolicy("models_remove"),
	http.MethodGet + " /api/agent/v1/models/mirror":              actionRoutePolicy("models_mirror_get"),
	http.MethodPut + " /api/agent/v1/models/mirror":              actionRoutePolicy("models_mirror_set"),
	http.MethodPost + " /api/agent/v1/models/mirror/redetect":    actionRoutePolicy("models_mirror_redetect"),
	http.MethodGet + " /api/agent/v1/models/kit/status":          actionRoutePolicy("models_kit_status"),
	http.MethodPost + " /api/agent/v1/models/kit/apply":          actionRoutePolicy("models_kit_apply"),
	http.MethodPost + " /api/agent/v1/models/switch":             actionRoutePolicy("models_source_switch"),
	http.MethodPost + " /api/agent/v1/models/byok/list":          actionRoutePolicy("models_byok_list"),
	http.MethodPost + " /api/agent/v1/models/byok/test":          actionRoutePolicy("models_byok_test"),
	http.MethodGet + " /api/agent/v1/models/magpie/status":       actionRoutePolicy("models_magpie_status"),
	http.MethodGet + " /api/agent/v1/models/magpie/models":       actionRoutePolicy("models_magpie_models"),
	http.MethodPost + " /api/agent/v1/models/magpie/takeover":    actionRoutePolicy("models_magpie_takeover"),
	http.MethodPost + " /api/agent/v1/models/magpie/restore":     actionRoutePolicy("models_magpie_restore"),
	http.MethodGet + " /api/agent/v1/models/accel":               actionRoutePolicy("models_accel_get"),
	http.MethodPut + " /api/agent/v1/models/accel":               actionRoutePolicy("models_accel_set"),
	http.MethodGet + " /api/agent/v1/models/multimodal":          actionRoutePolicy("models_multimodal_list"),
	http.MethodPost + " /api/agent/v1/models/multimodal/install": actionRoutePolicy("models_multimodal_install"),
	http.MethodPost + " /api/agent/v1/models/multimodal/remove":  actionRoutePolicy("models_multimodal_remove"),
	http.MethodGet + " /api/agent/v1/models/custom":              actionRoutePolicy("models_custom_list"),
	http.MethodPost + " /api/agent/v1/models/custom/probe":       actionRoutePolicy("models_custom_probe"),
	http.MethodPost + " /api/agent/v1/models/custom/install":     actionRoutePolicy("models_custom_install"),
	http.MethodPost + " /api/agent/v1/models/custom/import":      actionRoutePolicy("models_custom_import"),
	http.MethodPost + " /api/agent/v1/models/custom/remove":      actionRoutePolicy("models_custom_remove"),

	// System telemetry, Local Jury, and Work Items.
	http.MethodGet + " /api/agent/v1/system/status":           actionRoutePolicy("system_status"),
	http.MethodGet + " /api/agent/v1/local-arena/guard":       actionRoutePolicy("jury_guard"),
	http.MethodPost + " /api/agent/v1/local-arena/debates":    actionRoutePolicy("jury_run"),
	http.MethodPost + " /api/agent/v1/rooms/jury-verdicts":    actionRoutePolicy("jury_post_verdict"),
	http.MethodPost + " /api/agent/v1/work-items":             actionRoutePolicy("work_item_create"),
	http.MethodPost + " /api/agent/v1/work-items/query":       actionRoutePolicy("work_item_list"),
	http.MethodPost + " /api/agent/v1/work-items/get":         actionRoutePolicy("work_item_get"),
	http.MethodPost + " /api/agent/v1/work-items/updates":     actionRoutePolicy("work_item_update"),
	http.MethodPost + " /api/agent/v1/work-items/transitions": actionRoutePolicy("work_item_transition"),

	// Sidebar, Needs You inbox, Room lifecycle, Side Chats, and Message Pins.
	http.MethodGet + " /api/agent/v1/sidebar":                      actionRoutePolicy("sidebar_organization_get"),
	http.MethodPost + " /api/agent/v1/sidebar/groups":              actionRoutePolicy("sidebar_organization_update"),
	http.MethodPost + " /api/agent/v1/sidebar/groups/rename":       actionRoutePolicy("sidebar_organization_update"),
	http.MethodPost + " /api/agent/v1/sidebar/groups/delete":       actionRoutePolicy("sidebar_organization_update"),
	http.MethodPost + " /api/agent/v1/sidebar/groups/rooms/add":    actionRoutePolicy("sidebar_organization_update"),
	http.MethodPost + " /api/agent/v1/sidebar/groups/rooms/remove": actionRoutePolicy("sidebar_organization_update"),
	http.MethodPost + " /api/agent/v1/sidebar/sort":                actionRoutePolicy("sidebar_organization_update"),
	http.MethodPost + " /api/agent/v1/sidebar/collapse":            actionRoutePolicy("sidebar_organization_update"),
	http.MethodPost + " /api/agent/v1/sidebar/pin":                 actionRoutePolicy("sidebar_organization_pin"),
	http.MethodGet + " /api/agent/v1/inbox/needs-you":              actionRoutePolicy("inbox_needs_you_list"),
	http.MethodPost + " /api/agent/v1/inbox/needs-you/snooze":      actionRoutePolicy("inbox_needs_you_snooze"),
	http.MethodPost + " /api/agent/v1/inbox/needs-you/unsnooze":    actionRoutePolicy("inbox_needs_you_unsnooze"),
	http.MethodPost + " /api/agent/v1/rooms/get":                   actionRoutePolicy("room_get"),
	http.MethodPost + " /api/agent/v1/rooms/update":                actionRoutePolicy("room_update"),
	http.MethodPost + " /api/agent/v1/rooms/archive":               actionRoutePolicy("room_archive_update"),
	http.MethodPost + " /api/agent/v1/rooms/delete":                actionRoutePolicy("room_delete"),
	http.MethodPost + " /api/agent/v1/side-chats/list":             actionRoutePolicy("side_chat_list"),
	http.MethodPost + " /api/agent/v1/side-chats/create":           actionRoutePolicy("side_chat_create"),
	http.MethodPost + " /api/agent/v1/side-chats/update":           actionRoutePolicy("side_chat_update"),
	http.MethodPost + " /api/agent/v1/side-chats/recap":            actionRoutePolicy("side_chat_recap"),
	http.MethodPost + " /api/agent/v1/side-chats/compare":          actionRoutePolicy("side_chat_compare"),
	http.MethodPost + " /api/agent/v1/side-chats/delete":           actionRoutePolicy("side_chat_delete"),
	http.MethodPost + " /api/agent/v1/messages/pins/list":          actionRoutePolicy("message_pins_list"),
	http.MethodPost + " /api/agent/v1/messages/pin":                actionRoutePolicy("message_pin_add"),
	http.MethodPost + " /api/agent/v1/messages/unpin":              actionRoutePolicy("message_pin_remove"),

	// Personal Wiki & Memory.
	http.MethodGet + " /api/agent/v1/wiki/status":              actionRoutePolicy("wiki_status"),
	http.MethodPost + " /api/agent/v1/wiki/refresh":            actionRoutePolicy("wiki_refresh"),
	http.MethodGet + " /api/agent/v1/wiki/preview":             actionRoutePolicy("wiki_preview"),
	http.MethodGet + " /api/agent/v1/wiki/graph":               actionRoutePolicy("wiki_graph"),
	http.MethodPost + " /api/agent/v1/wiki/related":            actionRoutePolicy("wiki_related"),
	http.MethodGet + " /api/agent/v1/wiki/annotations":         actionRoutePolicy("wiki_annotations_list"),
	http.MethodPost + " /api/agent/v1/wiki/annotations":        actionRoutePolicy("wiki_annotations_add"),
	http.MethodPost + " /api/agent/v1/wiki/annotations/update": actionRoutePolicy("wiki_annotations_update"),
	http.MethodPost + " /api/agent/v1/wiki/annotations/delete": actionRoutePolicy("wiki_annotations_delete"),
	http.MethodGet + " /api/agent/v1/wiki/memory":              actionRoutePolicy("wiki_memory_list"),
	http.MethodPost + " /api/agent/v1/wiki/memory/get":         actionRoutePolicy("wiki_memory_get"),

	// Live Studio, Life Alchemy, Pinned Widgets, and Voice Briefing.
	http.MethodGet + " /api/agent/v1/studio/snapshot":            actionRoutePolicy("studio_snapshot"),
	http.MethodGet + " /api/agent/v1/studio/timelapse":           actionRoutePolicy("studio_timelapse"),
	http.MethodGet + " /api/agent/v1/alchemy/status":             actionRoutePolicy("alchemy_status"),
	http.MethodPost + " /api/agent/v1/alchemy/tickets/generate":  actionRoutePolicy("alchemy_tickets_generate"),
	http.MethodPost + " /api/agent/v1/alchemy/tickets/update":    actionRoutePolicy("alchemy_tickets_update"),
	http.MethodPost + " /api/agent/v1/alchemy/flashback/act":     actionRoutePolicy("alchemy_flashback_act"),
	http.MethodPost + " /api/agent/v1/alchemy/undercurrents/act": actionRoutePolicy("alchemy_undercurrents_act"),
	http.MethodGet + " /api/agent/v1/widgets":                    actionRoutePolicy("widgets_list"),
	http.MethodPost + " /api/agent/v1/widgets":                   actionRoutePolicy("widgets_create"),
	http.MethodPost + " /api/agent/v1/widgets/update":            actionRoutePolicy("widgets_update"),
	http.MethodPost + " /api/agent/v1/widgets/delete":            actionRoutePolicy("widgets_delete"),
	http.MethodGet + " /api/agent/v1/briefing/asr/status":        actionRoutePolicy("briefing_asr_status"),
	http.MethodPost + " /api/agent/v1/briefing/asr/refresh":      actionRoutePolicy("briefing_asr_refresh"),
	http.MethodPost + " /api/agent/v1/briefing/asr/action":       actionRoutePolicy("briefing_asr_action"),
	http.MethodGet + " /api/agent/v1/briefing/tts/status":        actionRoutePolicy("briefing_tts_status"),
	http.MethodPost + " /api/agent/v1/briefing/tts/refresh":      actionRoutePolicy("briefing_tts_refresh"),
	http.MethodPost + " /api/agent/v1/briefing/tts/action":       actionRoutePolicy("briefing_tts_action"),
	http.MethodPost + " /api/agent/v1/briefing/tts/speak":        actionRoutePolicy("briefing_tts_speak"),
	http.MethodGet + " /api/agent/v1/briefing/context":           actionRoutePolicy("briefing_context"),
	http.MethodPost + " /api/agent/v1/briefing/barge-in":         actionRoutePolicy("briefing_barge_in"),
	http.MethodGet + " /api/agent/v1/briefing/latest":            actionRoutePolicy("briefing_latest"),
	http.MethodPost + " /api/agent/v1/briefing/generate":         actionRoutePolicy("briefing_generate"),
	http.MethodGet + " /api/agent/v1/briefing/audio":             actionRoutePolicy("briefing_audio"),
	http.MethodPost + " /api/agent/v1/briefing/transcribe":       actionRoutePolicy("briefing_transcribe"),
	http.MethodPost + " /api/agent/v1/briefing/dj/speak":         actionRoutePolicy("briefing_dj_speak"),

	// Agent self-introspection.
	http.MethodGet + " /api/agent/v1/whoami/capabilities": actionRoutePolicy("whoami_capabilities"),

	// Agent confirmation status & event stream (Wave 4).
	http.MethodGet + " /api/agent/v1/confirmations/:requestId": actionRoutePolicy("confirmation_status_get"),
	http.MethodGet + " /api/agent/v1/events/stream":            actionRoutePolicy("events_stream"),

	// Agent composite views (Wave 6).
	http.MethodGet + " /api/agent/v1/brief/today":           actionRoutePolicy("brief_today"),
	http.MethodGet + " /api/agent/v1/rooms/:roomId/catchup": actionRoutePolicy("room_catchup"),

	// Library Image Gallery (AnotherMe-only).
	http.MethodGet + " /api/agent/v1/library/gallery":              actionRoutePolicy("gallery_list"),
	http.MethodPost + " /api/agent/v1/library/gallery/hide":        actionRoutePolicy("gallery_hide"),
	http.MethodPost + " /api/agent/v1/library/gallery/restore":     actionRoutePolicy("gallery_restore"),
	http.MethodPost + " /api/agent/v1/library/gallery/restore-all": actionRoutePolicy("gallery_restore_all"),
	http.MethodPost + " /api/agent/v1/library/gallery/clear":       actionRoutePolicy("gallery_clear"),

	// Library Full-Text Search, Storage Summary, and Trash (AnotherMe-only).
	http.MethodGet + " /api/agent/v1/library/documents/search": actionRoutePolicy("library_docs_search"),
	http.MethodGet + " /api/agent/v1/library/storage/summary":  actionRoutePolicy("library_storage_summary"),
	http.MethodGet + " /api/agent/v1/library/trash":            actionRoutePolicy("library_trash_list"),
	http.MethodPost + " /api/agent/v1/library/trash/move":      actionRoutePolicy("library_trash_move"),
	http.MethodPost + " /api/agent/v1/library/trash/restore":   actionRoutePolicy("library_trash_restore"),
	http.MethodPost + " /api/agent/v1/library/trash/purge":     actionRoutePolicy("library_trash_purge"),
}

func (p agentAPIRoutePolicy) allowsReadOnlySweep() bool {
	if p.ReadOnlySweepOverride != nil {
		return *p.ReadOnlySweepOverride
	}
	if p.Action == "" {
		return false
	}
	policy, ok := agentauth.LookupActionPolicy(p.Action)
	if !ok {
		return false
	}
	return policy.ReadOnlySweepAllowed
}
