import { studioAlchemyWidgetsMockResponse } from "./command-examples-studio-alchemy-widgets.js";
import {
  briefingCommandExamples,
  briefingMockResponse,
} from "./command-examples-briefing.js";

/**
 * Executable examples, deliberately independent of the server request schemas.
 * They run with a configured Room Context; no example names its Room or Task.
 */
export const skillMarkdown =
  "---\nname: release-check\ndescription: Checks releases.\n---\nCheck releases.\n";
const profileModule = (overview: string) => ({ overview, points: [] });
export const personalProfileDocument = {
  name: "Owner",
  background: {
    overview: "",
    points: [],
    timeline: [
      {
        kind: "employment" as const,
        period: "2019–Present",
        organization: "Acme",
        place: "",
        role: "Engineer",
        description: "",
        details: [],
      },
    ],
  },
  communication_style: profileModule("Direct."),
  working_style: profileModule("Plans first."),
  preferences: profileModule("Prefers mornings."),
  writing_style: profileModule("Short sentences."),
};
export const rawEvidenceId = "raw_0123456789abcdef_0123456789abcdef";
export const taskDetail = {
  task_id: "task_one",
  name: "Review report",
  status: "idle",
  origin_room_id: "room_one",
  work_room_id: "room_work",
  created_at: "2026-10-27T00:00:00Z",
  status_since: "2026-10-27T00:10:00Z",
  recent_activity: [
    { at: "2026-10-27T00:10:00Z", kind: "idle", summary: "Turn ended" },
  ],
  pending_approvals: [],
  last_report: { at: "2026-10-27T00:10:00Z", body: "Report ready." },
  queued_message_count: 0,
};
export const commandExamples: Record<string, string[]> = {
  search_capabilities: ["local image", "--limit", "5"],
  get_room_members: [],
  get_team_md: [],
  read_messages: [],
  search_messages: ["Contract"],
  send_message: ["--content", "Contract example"],
  send_message_card: [
    "--title",
    "Contract card",
    "--content",
    "Contract example",
  ],
  send_message_sequence: [
    "--content",
    "First",
    "--content",
    "Second",
    "--pause",
    "brief",
  ],
  send_direct_message: ["--content", "First", "--content", "Second"],
  send_emoji: ["message_one", "tada"],
  ask_user: [
    "--title",
    "Lunch order",
    "--questions",
    '[{"question":"Noodles or rice?","options":["Noodles","Rice"]}]',
  ],
  create_document: ["--title", "Report", "--content", "# Report\nEvidence"],
  list_documents: [],
  get_document: ["document_one", "-o", "download.txt"],
  apply_document_semantic_mutation: [
    "document_one",
    "--command",
    "set_title",
    "--title",
    "Updated report",
  ],
  replace_document: ["document_one", "download.html"],
  put_document_image: [
    "document_one",
    "playground/card.png",
    "--replace",
    "block_card",
  ],
  run_local_ocr: ["playground/card.png"],
  get_document_image: ["document_one", "block_card", "-o", "card-copy.png"],
  get_document_file: ["document_one", "block_file"],
  put_document_file: [
    "document_one",
    "playground/report.md",
    "--after",
    "block_card",
  ],
  get_document_comment_thread: ["thread_one"],
  reply_document_comment: [
    "thread_one",
    "--parent-comment-id",
    "comment_one",
    "--content",
    "Evidence",
  ],
  replace_document_comment_text: [
    "thread_one",
    "--content",
    "Updated evidence",
  ],
  list_available_agents: ["--limit", "10"],
  list_agent_templates: ["--category", "coding"],
  get_agent: ["--agent-id", "actor_agent"],
  dispatch_agent: [
    "--agent-id",
    "actor_specialist",
    "--content",
    "Audit the Q4 migration checklist and report back.",
  ],
  add_room_member: ["--agent-id", "actor_agent"],
  hand_off_to_room: [
    "--inbox",
    "room:room_two",
    "--content",
    "Plan the offsite with the travel Agents and tell me the result.",
  ],
  create_agent: [
    "--name",
    "Reviewer",
    "--description",
    "Reviews evidence.",
    "--prompt",
    "Check evidence.",
  ],
  update_agent: ["--agent-id", "actor_agent", "--name", "Reviewer"],
  list_connected_apps: [],
  connect_app: ["notion"],
  request_browser_connection: [],
  request_secure_form: [
    "--domain",
    "erp.acme.com",
    "--field",
    "username:username:Username:e12:username",
    "--field",
    "password:password:Password:e15:password",
  ],
  web_search: ["rust edition", "--limit", "3", "--recency", "month"],
  web_open: ["https://example.com/page", "--backend", "tavily"],
  list_web_backends: ["--backend", "tavily"],
  configure_web_local_search: [
    "--sources",
    "google,bing,baidu",
    "--limit",
    "10",
  ],
  connect_web_backend: ["tavily"],
  list_mcp_servers: [],
  mcp_serve: ["--transport", "stdio"],
  read_computer_permissions: [],
  request_computer_permission: ["--permissions", "screen_recording"],
  ask_herdr_pane: [
    "--pane",
    "w1:p1",
    "--state",
    "5",
    "--question",
    "Use A or B?",
    "--option",
    "A",
  ],
  herdr_core_status: [],
  herdr_core_list: ["--all", "--machine", "vps", "--status", "blocked"],
  herdr_core_get: ["vps/t7"],
  herdr_core_read: ["vps/t7", "--lines", "120"],
  herdr_core_run: [
    "--line",
    "echo ready",
    "--cwd",
    "/tmp",
    "--label",
    "linger.room=room_one",
    "--size",
    "120x36",
  ],
  herdr_core_send: ["vps/t7", "--text", "continue", "--if", "blocked"],
  herdr_core_keys: ["vps/t7", "--key", "y", "--key", "Enter"],
  herdr_core_interrupt: ["vps/t7", "--timeout", "5"],
  herdr_core_kill: ["vps/t7"],
  herdr_core_rm: ["vps/t7"],
  herdr_core_exec: ["--line", "uname -a", "--on", "vps", "--timeout", "10"],
  herdr_core_file_read: ["/tmp/notes.txt", "--offset", "0", "--limit", "50"],
  herdr_core_file_edit: ["/tmp/notes.txt", "--old", "before", "--new", "after"],
  herdr_core_file_write: ["/tmp/notes.txt", "--content", "hello\n"],
  herdr_core_templates: [],
  herdr_core_machines: [],
  ask_herdr_core_terminal: [
    "--address",
    "vps/t7",
    "--turn",
    "4",
    "--status-ms",
    "1732670400000",
    "--question",
    "Approve deploy?",
    "--option-keys",
    "Approve=y,Enter",
    "--option",
    "Abort",
  ],
  list_auto_reminders: [],
  set_auto_reminders: ["connection_one", "--off"],
  cancel_app_confirmation: ["decision_one"],
  act_under_mandate: [
    "--rule",
    "pr_0123456789abcdef0123456789abcdef",
    "--source",
    "gmail",
    "--external-id",
    "thread_1",
    "--title",
    "Review the contract change",
    "--brief",
    "Compare the new terms with the signed contract.",
  ],
  list_proactive_subscriptions: ["--work-item", "workitem_one"],
  drop_proactive_subscription: [
    "--subscription",
    "tsub_0123456789abcdef0123456789abcdef",
    "--reason",
    "Thread concluded",
  ],
  record_shadow_divergence: [
    "--rule",
    "pr_0123456789abcdef0123456789abcdef",
    "--matter",
    "AWS invoice",
    "--would",
    "track",
    "--took",
    "notify",
  ],
  search_app_tools: [
    "read",
    "--connectionId",
    "connection_one",
    "--name",
    "notion",
    "--limit",
    "1",
  ],
  execute_app_tool: [
    "--connectionId",
    "connection_one",
    "--toolSlug",
    "NOTION_FETCH_PAGE",
    "--toolVersion",
    "20261009_00",
    "--arguments",
    '{"page_id":"page_one"}',
  ],
  search_knowledge: [
    "report",
    "--date-from",
    "2026-10-01",
    "--date-to",
    "2026-10-09",
    "--event-from",
    "2026-09-01",
    "--as-of",
    "2026-10-09",
    "--scope",
    "originals",
    "--page",
    "2",
  ],
  read_knowledge: [rawEvidenceId, "--section-id", "summary", "--offset", "0"],
  list_meetings: ["--limit", "10"],
  regenerate_meeting_summary: ["capture_one"],
  list_tracking_items: [],
  add_tracking_item: [
    "--item",
    '{"kind":"todo","content":"Send pricing","due_at":null,"due_text":"next week","source_ref":"message_one","source_date":"2026-10-23","source_timezone":"Asia/Shanghai","idempotency_key":"pricing"}',
  ],
  update_tracking_item: [
    "--item",
    '{"kind":"todo","content":"Send pricing","due_at":null,"due_text":"next week","source_ref":"message_one","source_date":"2026-10-23","source_timezone":"Asia/Shanghai","id":"ti_00000000000000000000000000000001","expected_revision":1,"status":"open"}',
  ],
  complete_tracking_item: [
    "--item",
    '{"id":"ti_00000000000000000000000000000001","expected_revision":1}',
  ],
  publish_skill: ["playground/skill/release-check"],
  create_room: [
    "--name",
    "Review room",
    "--member-id",
    "actor_agent",
    "--content",
    "Contract example",
  ],
  create_team_md: ["--content", "# Team\nReview evidence."],
  create_task: ["--name", "Review report", "--requirement", "Contract example"],
  check_task: ["--task-id", "task_one"],
  send_task: [
    "--task-id",
    "task_one",
    "--message",
    "Use the Q3 data.",
    "--steer",
  ],
  stop_task: ["--task-id", "task_one"],
  update_task: [
    "--task-id",
    "task_one",
    "--state",
    "waiting",
    "--wait-reason",
    "Waiting on CI checks",
    "--wake-source",
    "github:pr#42",
    "--external-links",
    '[{"kind":"pr","label":"PR #42","url":"https://github.com/example/repo/pull/42","status":"open"}]',
  ],
  get_routine_trigger_options: [],
  get_routine: ["routine_one"],
  create_routine: [
    "--name",
    "Review",
    "--content",
    "Review the report",
    "--daily",
    "09:00",
    "--timezone",
    "Asia/Shanghai",
  ],
  list_routines: [],
  pause_routine: ["routine_one"],
  enable_routine: ["routine_one"],
  run_routine: ["routine_one"],
  update_routine: ["routine_one", "--name", "Review"],
  delete_routine: ["routine_one"],
  list_routine_runs: ["routine_one", "--limit", "10"],
  cancel_routine_run: [
    "routine_one",
    "--run",
    "rrun_0123456789abcdef0123456789abcdef",
  ],
  report_routine_source_failure: [
    "routine_one",
    "--source",
    "GitHub",
    "--reason",
    "OAuth token expired",
  ],
  watch_pr_routine: [
    "oldwinter/linger#42",
    "--for",
    "2h",
    "--max-attempts",
    "2",
    "--model",
    "fast",
  ],
  stop_watch_pr_routine: ["oldwinter/linger#42"],
  create_webhook: [
    "--name",
    "GitHub PRs",
    "--adapter",
    "github",
    "--where",
    "action=opened",
    "--pick",
    "action",
    "--subject-from",
    "repository.full_name",
  ],
  list_webhooks: ["--limit", "10"],
  get_webhook: ["wh_0123456789abcdef0123456789abcdef"],
  update_webhook: [
    "wh_0123456789abcdef0123456789abcdef",
    "--name",
    "GitHub PRs Updated",
    "--off",
  ],
  rotate_webhook_secret: ["wh_0123456789abcdef0123456789abcdef"],
  list_webhook_deliveries: [
    "wh_0123456789abcdef0123456789abcdef",
    "--limit",
    "10",
  ],
  check_webhook: ["wh_0123456789abcdef0123456789abcdef", "--limit", "10"],
  delete_webhook: ["wh_0123456789abcdef0123456789abcdef"],
  list_external_askers: ["--include-revoked"],
  allow_external_asker: [
    "--provider",
    "slack",
    "--workspace",
    "T012345",
    "--user",
    "U99999",
    "--name",
    "Alice",
  ],
  revoke_external_asker: ["eask_0123456789abcdef0123456789abcdef"],
  list_external_channel_bindings: [],
  upsert_external_channel_binding: [
    "--provider",
    "slack",
    "--workspace",
    "T012345",
    "--workspace-name",
    "Acme",
    "--bot-id",
    "UBOT01",
  ],
  delete_external_channel_binding: ["echb_0123456789abcdef0123456789abcdef"],
  list_external_conversation_links: ["--limit", "25"],
  leave_external_thread: [
    "--leave-thread",
    "ecl_0123456789abcdef0123456789abcdef",
  ],
  bind_external_thread: [
    "ecl_0123456789abcdef0123456789abcdef",
    "--work-item",
    "wi_0123456789abcdef",
  ],
  prepare_external_reply: [
    "ecl_0123456789abcdef0123456789abcdef",
    "--body",
    "Checks are green.",
  ],
  get_personal_profile: [],
  start_personal_profile_build: [],
  write_personal_profile: [
    "--base-revision",
    "personal_profile_revision_one",
    "--content",
    JSON.stringify(personalProfileDocument),
  ],
  get_account_profile: [],
  update_account_profile: ["--name", "Alice", "--organization", "Acme"],
  get_look_around_config: [],
  update_look_around_config: [
    "--on",
    "--preset",
    "weekdays_4h",
    "--repo",
    "oldwinter/linger",
  ],
  list_look_around_suggestions: ["--status", "open"],
  trigger_look_around_run: ["--agent-id", "actor_specialist"],
  create_look_around_suggestion: [
    "--title",
    "Review stalled PR #252",
    "--summary",
    "PR has been open for 3 days with passing CI.",
    "--category",
    "pr_review",
    "--priority",
    "high",
    "--source-url",
    "https://github.com/oldwinter/linger/pull/252",
  ],
  export_agent_package: ["--output", "playground/exported.linger-agent.zip"],
  import_agent_package: [
    "--file",
    "playground/bot.linger-agent.zip",
    "--dry-run",
  ],
  list_agent_avatars: [],
  update_agent_avatar: [
    "--agent-id",
    "actor_specialist",
    "--figure",
    "fox",
    "--color",
    "#356B70",
  ],
  reset_agent_avatar: ["--agent-id", "actor_specialist"],
  sync_wiki_vault: [
    "--dir",
    "playground/wiki-vault",
    "--mode",
    "bidirectional",
    "--obsidian",
    "--dry-run",
  ],
  export_wiki_garden: [
    "--output",
    "playground/garden",
    "--collection",
    "topics",
    "--dry-run",
  ],
  propose_wiki_update: [
    "--page",
    "projects/lingerx",
    "--kind",
    "add_fact",
    "--title",
    "PostgreSQL single-database queue",
    "--content",
    "Background jobs run through River on PostgreSQL.",
    "--section",
    "Architecture",
    "--ref",
    "PR #789",
  ],
  privacy_status: [],
  privacy_savings_get: [],
  privacy_savings_set_reference: ["claude-sonnet-4-5"],
  privacy_policy_set: ["--mode", "strict"],
  privacy_glossary_add: ["Project-Atlas", "--category", "project_code"],
  privacy_glossary_remove: ["Project-Atlas", "--reason", "Project launched"],
  privacy_glossary_clear: ["--reason", "Reset glossary"],
  privacy_vault_clear: ["--session", "default", "--reason", "End of session"],
  models_status: [],
  models_list: ["--state", "active", "--limit", "10"],
  models_refresh: [],
  models_load: ["qwen3-4b:Q4_K_M"],
  models_unload: ["qwen3-4b:Q4_K_M"],
  models_cancel: ["qwen3-4b:Q4_K_M"],
  models_download: ["qwen3-4b:Q4_K_M", "--reason", "Offline local chat"],
  models_remove: ["qwen3-4b:Q4_K_M", "--reason", "Reclaim disk space"],
  models_mirror_get: [],
  models_mirror_set: ["cn"],
  models_mirror_redetect: [],
  models_kit_status: [],
  models_kit_apply: ["--channel", "stable", "--reason", "Update local engine"],
  models_source_switch: ["--mode", "subscription", "--runtime", "claude"],
  models_byok_list: [],
  models_byok_test: ["--model-id", "gpt-4.1-mini"],
  models_magpie_status: [],
  models_magpie_models: [],
  models_magpie_takeover: [
    "--runtimes",
    "claude,codex",
    "--fallback-policy",
    "local_omlx",
  ],
  models_magpie_restore: ["--reason", "Restore original configs"],
  models_accel_get: [],
  models_accel_set: ["--enabled", "true"],
  models_multimodal_list: [],
  models_multimodal_install: [
    "lx-kokoro-v1.1-multi",
    "--reason",
    "Install TTS model",
  ],
  models_multimodal_remove: [
    "lx-kokoro-v1.1-multi",
    "--reason",
    "Free disk space",
  ],
  models_custom_list: [],
  models_custom_probe: ["BAAI/bge-m3-onnx", "--source", "huggingface"],
  models_custom_install: [
    "BAAI/bge-m3-onnx",
    "--category",
    "embedding",
    "--reason",
    "Add custom embedding model",
  ],
  models_custom_import: [
    "/Users/demo/models/my-onnx",
    "--category",
    "embedding",
  ],
  models_custom_remove: [
    "custom-baai-bge-m3-onnx",
    "--reason",
    "Remove custom model",
  ],
  system_status: [],
  jury_guard: [],
  jury_run: [
    "Adaptive KV Compression Paper",
    "--preset",
    "magi",
    "--model",
    "qwen3.5-9b",
    "--rounds",
    "1",
  ],
  jury_post_verdict: [
    "--verdict-file",
    "playground/magi-verdict.json",
    "--format",
    "html_card",
  ],
  forget_memory: [
    "--fact",
    "old staging password policy",
    "--scope",
    "all",
    "--reason",
    "Superseded by SSO",
  ],
  tidy_memory: [],
  work_item_list: ["--state", "open"],
  work_item_get: ["wi_example_1"],
  work_item_create: [
    "--title",
    "Verify migration rollback",
    "--parent",
    "wi_parent_1",
    "--deliverables",
    '[{"kind":"pr","label":"PR #848","ref":"https://github.com/oldwinter/linger/pull/848"}]',
  ],
  work_item_update: [
    "wi_example_1",
    "--version",
    "1",
    "--parent",
    "wi_parent_1",
    "--deliverables",
    '[{"kind":"report","label":"Audit","ref":"docs/audit.md"}]',
  ],
  work_item_transition: [
    "wi_example_1",
    "--version",
    "2",
    "--resolution",
    "completed",
    "--force",
    "--reason",
    "Verified manually",
  ],
  get_crew_overview: [],
  diagnose_crew: [
    "--template",
    "expert_panel",
    "--focus",
    "Streamline weekly product release review",
  ],
  dry_run_crew: [
    "--sample-request",
    "Prepare weekly release notes and check risks",
    "--suggestion-id",
    "csug_example_1",
    "--op",
    "op_scenario_1",
  ],
  resolve_crew_route: ["--scenario-key", "release_review"],
  sidebar_organization_get: [],
  sidebar_group_create: [
    "Daily Life",
    "--agent-id",
    "actor_agent_1",
    "--room-id",
    "room_one",
  ],
  sidebar_group_rename: ["sec_life", "Life & Home"],
  sidebar_group_delete: ["sec_life"],
  sidebar_group_add: ["sec_life", "--room-id", "room_two"],
  sidebar_group_remove: ["sec_life", "--room-id", "room_two"],
  sidebar_sort: ["running-first"],
  sidebar_collapse: ["sec_life"],
  sidebar_organization_pin: ["--room-id", "room_one"],
  inbox_needs_you_list: [],
  inbox_needs_you_snooze: [
    "--kind",
    "decision",
    "--id",
    "dec_example_1",
    "--for",
    "2h",
  ],
  inbox_needs_you_unsnooze: ["--kind", "decision", "--id", "dec_example_1"],
  room_get: ["room_one"],
  room_update: ["room_one", "--name", "Release Ops"],
  room_archive: ["room_one"],
  room_unarchive: ["room_one"],
  room_delete: ["room_old_1", "--rationale", "Project archived"],
  message_pins_list: ["--room-id", "room_one"],
  message_pin_add: ["message_one", "--room-id", "room_one"],
  message_pin_remove: ["message_one", "--room-id", "room_one"],
  side_chat_list: ["room_one", "--kind", "standard"],
  side_chat_create: [
    "room_one",
    "--kind",
    "standard",
    "--title",
    "Release branch",
  ],
  side_chat_update: ["side_one", "--title", "Reviewed branch"],
  side_chat_recap: ["side_one", "--summary", "Decision recorded."],
  side_chat_compare: ["side_one"],
  side_chat_delete: ["side_one", "--rationale", "No longer needed"],
  wiki_status: [],
  wiki_refresh: ["--page", "projects/lingerx"],
  wiki_preview: ["--refresh-id", "wref_example_1"],
  wiki_graph: [],
  wiki_related: ["doc_wiki_1", "--limit", "5"],
  wiki_annotations_list: ["--page", "projects/lingerx"],
  wiki_annotations_add: [
    "--page",
    "projects/lingerx",
    "--kind",
    "pinned_fact",
    "--content",
    "Always keep CLI parity synchronized.",
  ],
  wiki_annotations_update: [
    "wanno_example_1",
    "--content",
    "Updated pinned fact.",
  ],
  wiki_annotations_delete: [
    "wanno_example_1",
    "--rationale",
    "Superseded by newer ADR",
  ],
  wiki_memory_list: ["--kind", "meeting", "--limit", "10"],
  wiki_memory_get: ["memory_0123456789abcdef01234567"],
  studio_snapshot: [],
  studio_timelapse: [
    "--from",
    "2026-12-13T00:00:00Z",
    "--to",
    "2026-12-14T00:00:00Z",
  ],
  alchemy_status: ["--months", "6", "--day", "2026-12-14"],
  alchemy_tickets_generate: ["--month", "2026-12"],
  alchemy_tickets_update: [
    "ltick_example_1",
    "--stamp",
    "lantern",
    "--note",
    "Shipped CLI parity.",
  ],
  alchemy_flashback_act: [
    "--source-ref",
    "mem_ref_1",
    "--action",
    "save_note",
    "--date",
    "2026-12-14",
    "--note",
    "Keep weekly rhythm steady.",
  ],
  alchemy_undercurrents_act: [
    "lexp_example_1",
    "--action",
    "try",
    "--note",
    "Protect morning deep work.",
  ],
  widgets_list: [],
  widgets_create: [
    "--room-id",
    "room_one",
    "--message-id",
    "message_one",
    "--title",
    "Release Health",
    "--html",
    "<section>All checks green</section>",
    "--size",
    "medium",
    "--rationale",
    "Track sprint CI",
  ],
  widgets_update: [
    "pwid_example_1",
    "--size",
    "wide",
    "--desktop-pinned",
    "--rationale",
    "Pin release metrics",
  ],
  widgets_delete: ["pwid_example_1", "--rationale", "Sprint finished"],
  get_personal_goals: ["--status", "active"],
  whoami_capabilities: ["--capabilities"],
  doctor_diagnostics: ["--offline"],
  wait_approval: ["dec_example_1", "--timeout", "10s", "--interval", "500ms"],
  events_tail: [
    "--room-id",
    "room_one",
    "--max-events",
    "1",
    "--timeout",
    "5s",
  ],
  brief_today: ["--window-hours", "24", "--limit", "5"],
  room_catchup: ["--room-id", "room_one", "--since", "6h", "--limit", "10"],
  skills_preflight: ["--commands", "pulse goals,brief today", "--offline"],
  gallery_list: ["--origin", "generated", "--limit", "10"],
  gallery_hide: ["doc_ver_example_1"],
  gallery_restore: ["doc_ver_example_1"],
  gallery_restore_all: [],
  gallery_clear: ["--origin", "generated", "--rationale", "Declutter drafts"],
  library_docs_search: ["quarterly budget", "--limit", "10"],
  library_storage_summary: [],
  library_trash_list: ["--limit", "10"],
  library_trash_move: ["document_one"],
  library_trash_restore: ["document_one"],
  library_trash_purge: ["--all", "--rationale", "Reclaim storage space"],
  meetings_memo_get: ["capture_one"],
  meetings_memo_set: ["capture_one", "--content", "Private follow-up notes"],
  meetings_transcript_get: ["capture_one"],
  meetings_transcript_edit: [
    "capture_one",
    "--operation",
    "edit_text",
    "--segment-id",
    "seg_1",
    "--text",
    "Corrected transcript line",
  ],
  meetings_speaker_set: [
    "capture_one",
    "speaker_0",
    "--display-name",
    "Alice Chen",
  ],
  meetings_speaker_delete: ["capture_one", "speaker_0"],
  meetings_hide: ["capture_one", "--rationale", "Accidental test recording"],
  meetings_preferences_get: [],
  meetings_preferences_set: [
    "--default-template",
    "decisions_actions",
    "--default-length",
    "concise",
  ],
  meetings_templates_list: [],
  meetings_templates_create: [
    "--slug",
    "weekly_standup",
    "--name-en",
    "Weekly Standup",
    "--default-length",
    "concise",
  ],
  meetings_templates_update: [
    "mstpl_example_1",
    "--name-en",
    "Updated Weekly Standup",
  ],
  meetings_templates_delete: [
    "mstpl_example_1",
    "--rationale",
    "Retired quarterly format",
  ],
  meetings_templates_favorite: ["one_on_one", "--favorite"],
  meetings_series_defaults_set: [
    "cal_weekly_eng",
    "--template",
    "decisions_actions",
    "--length",
    "concise",
  ],
  meetings_series_defaults_delete: ["cal_weekly_eng"],
  ...briefingCommandExamples,
};

export const fileExamples = [
  {
    command: ["docs", "get"],
    args: ["docs", "get", "document_one", "-o", "raw.txt", "--raw"],
  },
  {
    command: ["docs", "replace"],
    args: ["docs", "replace", "document_one", "download.html"],
    downloadFirst: true,
  },
];

export const magiVerdictFixture = {
  schema_version: 1,
  debate_id: "debate_magi_1",
  topic: "Adaptive KV Compression Paper",
  jury_mode: "single_local_multi_persona",
  summary: "2/3 Consensus · 1 Divergence on 32k context recall.",
  verdict_label: "split",
  tallies: { support: 2, caution: 0, oppose: 1, abstain: 0 },
  jurors: [
    {
      persona_id: "magi_melchior",
      name: "MELCHIOR",
      role_label: "Empirical Verifier",
      model_id: "qwen3.5-9b",
      provider: "local",
      stance: "support",
      light: "green",
      headline: "Verified throughput gain in section 4.2.",
      latency_ms: 480,
    },
  ],
  consensus: ["Keep read-only isolation with zero auto Wiki writes."],
  divergences: [],
  recommended_next_steps: [
    "[Adopt into Wiki] Record section 4.2 throughput benchmarks.",
  ],
  rounds_completed: 1,
  total_tokens: 610,
  budget_exhausted: false,
  parse_mode: "structured",
  memory_guard: {
    constrained_24gb: true,
    max_active_debates: 1,
    effective_concurrency: 2,
    active_local_model_id: "qwen3.5-9b",
    multi_local_blocked: true,
    shared_prefix_cache_enabled: true,
    estimated_kv_delta_mib: 148,
  },
  details_collapsed_by_default: true,
  created_at: "2026-12-09T06:30:00Z",
};

export function memoryForgetMockPayload(body: {
  fact: string;
  scope?: "all" | "user" | "agent" | "knowledge";
}) {
  return {
    fact: body.fact,
    scope: body.scope ?? "all",
    user_memory: {
      updated: true,
      version: 4,
      removed_count: 1,
      removed_entries: [
        { section: "profile", text: "Uses old staging password policy" },
      ],
    },
    agent_memory: {
      agents_updated: 1,
      removed_count: 1,
      retired_recorded: 2,
      agents: [
        {
          agent_actor_id: "actor_agent_1",
          revision: 7,
          removed_lines: ["- Old staging password policy"],
        },
      ],
    },
    knowledge: {
      session_facts_removed: 1,
      tracking_items_removed: 1,
      wiki_pages_excluded: ["ops/staging.md"],
    },
    total_affected: 5,
  };
}

export function agentWorkItemMockPayload(
  overrides?: Partial<{
    id: string;
    state: "open" | "in_progress" | "waiting" | "resolved";
    resolution?: "completed" | "failed" | "not_planned" | "duplicate";
    version: number;
  }>,
) {
  const actor = {
    id: "actor_agent_1",
    kind: "agent" as const,
    display_name: "Codex",
  };
  return {
    id: overrides?.id ?? "wi_example_1",
    number: 42,
    kind: "issue" as const,
    title: "Verify migration rollback",
    description: "",
    referenced_actors: [],
    priority: "medium" as const,
    state: overrides?.state ?? "open",
    ...(overrides?.resolution ? { resolution: overrides.resolution } : {}),
    version: overrides?.version ?? 1,
    created_by: actor,
    updated_by: actor,
    assignees: [
      {
        actor,
        assigned_by: actor,
        assigned_at: "2026-12-12T10:00:00Z",
      },
    ],
    explicit_access_grants: [],
    parent_work_item_id: "wi_parent_1",
    parent_work_item: {
      id: "wi_parent_1",
      number: 40,
      title: "Phase 3A rollout",
      state: "in_progress" as const,
    },
    child_work_items: [],
    external_links: [],
    deliverables: [
      {
        kind: "pr" as const,
        label: "PR #848",
        ref: "https://github.com/oldwinter/linger/pull/848",
      },
    ],
    origin_room_id: "room_one",
    created_at: "2026-12-12T10:00:00Z",
    updated_at: "2026-12-12T10:05:00Z",
  };
}

export async function optionalAgentDomainMockResponse(
  endpoint: string,
  request: Request,
): Promise<Response | undefined> {
  if (endpoint === "/api/agent/v1/brief/today") {
    return Response.json(
      {
        generated_at: "2026-12-27T08:00:00Z",
        window_hours: 24,
        pending_confirmations: [
          {
            request_id: "dec_brief_1",
            action: "room.delete",
            room_id: "room_one",
            status: "pending",
            summary: "Confirm deletion of archived room",
            expires_at: "2026-12-27T08:10:00Z",
          },
        ],
        active_work_items: [
          {
            id: "wi_brief_1",
            room_id: "room_one",
            title: "Ship Wave 6 composite governance",
            status: "in_progress",
            updated_at: "2026-12-27T07:55:00Z",
          },
        ],
        recent_failed_runs: [
          {
            run_id: "run_brief_fail_1",
            room_id: "room_one",
            status: "failed",
            error_summary: "Provider timeout",
            updated_at: "2026-12-27T07:50:00Z",
          },
        ],
        active_goals: [
          {
            id: "goal_brief_1",
            title: "Complete AI-Native CLI roadmap",
            status: "active",
            health: "on_track",
            progress_percent: 95,
            target_date: "2026-12-31",
          },
        ],
        summary_counts: {
          pending_confirmations: 1,
          active_work_items: 1,
          recent_failed_runs: 1,
          active_goals: 1,
          truncated: false,
        },
      },
      { headers: { "cache-control": "no-store" } },
    );
  }
  if (
    endpoint.startsWith("/api/agent/v1/rooms/") &&
    endpoint.endsWith("/catchup")
  ) {
    const roomId = decodeURIComponent(
      endpoint.slice(
        "/api/agent/v1/rooms/".length,
        endpoint.length - "/catchup".length,
      ),
    );
    return Response.json(
      {
        room: {
          id: roomId,
          name: "Engineering",
          kind: "room",
        },
        window: {
          since: "2026-12-27T02:00:00Z",
          until: "2026-12-27T08:00:00Z",
          message_count: 1,
          truncated: false,
        },
        highlights: [
          {
            message_id: "msg_catchup_1",
            author_actor_id: "actor_human_1",
            author_display_name: "Alice",
            author_kind: "human",
            message_kind: "conversation",
            excerpt: "Wave 6 composite API contract looks ready.",
            created_at: "2026-12-27T07:45:00Z",
          },
        ],
        open_work_items: [
          {
            id: "wi_catchup_1",
            room_id: roomId,
            title: "Verify Wave 6 gates",
            status: "open",
            updated_at: "2026-12-27T07:40:00Z",
          },
        ],
        pending_confirmations: [],
        recent_runs: [
          {
            run_id: "run_catchup_1",
            agent_actor_id: "actor_agent_1",
            status: "completed",
            summary: "Reviewed diff",
            updated_at: "2026-12-27T07:30:00Z",
          },
        ],
      },
      { headers: { "cache-control": "no-store" } },
    );
  }
  if (endpoint.startsWith("/api/agent/v1/confirmations/")) {
    const requestId = decodeURIComponent(
      endpoint.slice("/api/agent/v1/confirmations/".length),
    );
    return Response.json(
      {
        request_id: requestId,
        action: "room.delete",
        status: "approved",
        created_at: "2026-12-27T06:00:00Z",
        decided_at: "2026-12-27T06:00:05Z",
        expires_at: "2026-12-27T06:10:00Z",
        execution_status: "succeeded",
        summary: "Room deleted after Sponsor approval.",
      },
      { headers: { "cache-control": "no-store" } },
    );
  }
  if (endpoint === "/api/agent/v1/events/stream") {
    const line = JSON.stringify({
      seq: 1,
      type: "message.created",
      occurred_at: "2026-12-27T06:00:00Z",
      room_id: "room_one",
      actor_id: "actor_human_1",
      resource_id: "msg_example_1",
      excerpt: "Contract example event",
    });
    return new Response(`${line}\n`, {
      status: 200,
      headers: {
        "content-type": "application/x-ndjson",
        "cache-control": "no-store",
      },
    });
  }
  if (endpoint === "/api/agent/v1/whoami/capabilities") {
    return Response.json({
      actor: {
        kind: "anotherme",
        agent_id: "agent_example_1",
        tenant_id: "tenant_example_1",
        room_id: "room_one",
        task_context: false,
        sponsor_bound: true,
      },
      policy: {
        mode: "default",
        read_only_sweep: false,
        external_taint: false,
        allowed_tiers: ["tier_a", "tier_b", "tier_c", "legacy"],
        allowed_action_count: 180,
        restricted_reasons: [],
      },
      sandbox_passport: {
        backend: "seatbelt",
        enforced: true,
        read_only_sweep: false,
        network_mode: "loopback_only",
        writable_scope_labels: ["workspace"],
        denied_categories: ["ssh_keys"],
        git_gateway_repos: ["oldwinter/linger"],
      },
      output_controls: {
        supported_flags: ["fields", "compact", "max_tokens"],
      },
    });
  }
  if (endpoint === "/api/agent/v1/personal-pulse/goals/query") {
    return Response.json({
      goals: [
        {
          id: "goal_example_1",
          title: "Ship Wave 1 AI-Native Parity",
          outcome: "All Agent API routes have verified CLI parity and gates.",
          status: "active",
          health: "on_track",
          health_reason: "All milestones green.",
          cadence: "weekly",
          target_date: "2026-12-31",
          contract_locked: true,
          contract_revision: 2,
          progress_percent: 50,
          checkpoints: [
            {
              id: "cp_1",
              title: "Unify read_only_sweep policy",
              kind: "deliverable",
              verified: true,
              work_item_id: "wi_example_1",
              evidence_note: "Unit tests green.",
            },
            {
              id: "cp_2",
              title: "Wire pulse goals CLI",
              kind: "deliverable",
              verified: false,
              ready_to_verify: true,
            },
          ],
          boundaries: {
            write_policy: "read_only_during_sweep",
            budget_cap: "$5/day",
            quiet_hours: "23:00-07:00",
            notes: "Require human review before merging.",
          },
          linked_work_item_ids: ["wi_example_1"],
        },
      ],
    });
  }
  if (endpoint === "/api/agent/v1/computer/local-ocr") {
    return Response.json({
      text: "Sample OCR Card",
      lines: [
        {
          text: "Sample OCR Card",
          confidence: 0.992,
          box: [
            [8, 10],
            [180, 10],
            [180, 34],
            [8, 34],
          ],
        },
      ],
      latency_ms: 120.5,
      provider: "CoreMLExecutionProvider",
      model: "pp-ocrv6-medium",
    });
  }
  if (endpoint === "/api/agent/v1/memory/forget") {
    const body = (await request.json()) as {
      fact: string;
      scope?: "all" | "user" | "agent" | "knowledge";
    };
    return Response.json(memoryForgetMockPayload(body));
  }
  if (endpoint === "/api/agent/v1/memory/tidy") {
    return Response.json({
      agent_actor_id: "actor_agent_1",
      status: "started",
      message: "Agent working memory consolidation started.",
    });
  }
  if (endpoint === "/api/agent/v1/work-items") {
    return Response.json({
      work_item: agentWorkItemMockPayload(),
      replayed: false,
    });
  }
  if (endpoint === "/api/agent/v1/work-items/query") {
    return Response.json({
      items: [agentWorkItemMockPayload()],
      page: { has_more: false },
    });
  }
  if (endpoint === "/api/agent/v1/work-items/get") {
    return Response.json({
      work_item: agentWorkItemMockPayload(),
      replayed: false,
    });
  }
  if (endpoint === "/api/agent/v1/work-items/updates") {
    return Response.json({
      work_item: agentWorkItemMockPayload({ version: 2 }),
      replayed: false,
    });
  }
  if (endpoint === "/api/agent/v1/work-items/transitions") {
    return Response.json({
      work_item: agentWorkItemMockPayload({
        state: "resolved",
        resolution: "completed",
        version: 3,
      }),
      replayed: false,
    });
  }
  if (endpoint === "/api/agent/v1/crew/overview") {
    return Response.json({
      crew_state_version: 1,
      availability: { status: "ready", model_label: "local-qwen" },
      preferences: {
        proactive_enabled: true,
        preferred_templates: ["expert_panel"],
        declined_matter_keys: [],
        updated_at: "2026-12-13T08:00:00Z",
      },
      templates: [
        {
          id: "by_purpose",
          label_key: "crew.templates.by_purpose.label",
          summary_key: "crew.templates.by_purpose.summary",
          combinable: true,
        },
        {
          id: "expert_panel",
          label_key: "crew.templates.expert_panel.label",
          summary_key: "crew.templates.expert_panel.summary",
          combinable: true,
        },
        {
          id: "life_assistant",
          label_key: "crew.templates.life_assistant.label",
          summary_key: "crew.templates.life_assistant.summary",
          combinable: true,
        },
        {
          id: "life_wheel",
          label_key: "crew.templates.life_wheel.label",
          summary_key: "crew.templates.life_wheel.summary",
          combinable: true,
          default_focus_areas: [
            "health",
            "career",
            "finances",
            "growth",
            "family",
            "intimacy",
            "friends",
            "leisure",
          ],
        },
      ],
      helpers: [
        {
          actor_id: "actor_helper_1",
          display_name: "Writer",
          description: "Drafts weekly updates and notes.",
          status: "active",
          eligible_for_crew: true,
          group_ids: [],
          scenario_ids: [],
        },
      ],
      groups: [],
      scenarios: [],
      recent_suggestions: [],
      recent_revisions: [],
    });
  }
  if (endpoint === "/api/agent/v1/crew/diagnose") {
    return Response.json({
      crew_state_version: 1,
      model_used: "local-qwen",
      suggestion: {
        id: "csug_example_1",
        origin: "manual",
        status: "proposed",
        verdict: "propose",
        template_lens: "expert_panel",
        recommended_template: "expert_panel",
        matter_key: "release_review_handoff",
        base_crew_version: 1,
        headline: "Split drafting and review for weekly releases",
        summary:
          "Assign Writer as entry and Checker as reviewer for new release reviews.",
        facts: [
          {
            statement: "Four recent tasks were manually handed off.",
            basis: "observed_fact",
            evidence_ids: ["ev_1"],
          },
        ],
        bottlenecks: [
          {
            kind: "manual_handoff",
            summary: "Drafts bounce back for manual edits.",
            helper_actor_ids: ["actor_helper_1"],
            evidence_ids: ["ev_1"],
          },
        ],
        operations: [
          {
            operation_id: "op_scenario_1",
            kind: "upsert_scenario",
            template_lens: "expert_panel",
            target_kind: "scenario",
            target_label: "Release Review",
            before_summary: "No dedicated scenario division.",
            after_summary: "Writer drafts and returns draft for review.",
            impact_scope: "Applies to new Release Review tasks only.",
            evidence_ids: ["ev_1"],
            selectable: true,
            payload: {
              scenario_key: "release_review",
              scenario_name: "Release Review",
              template_kind: "expert_panel",
              entry_agent_actor_id: "actor_helper_1",
              handoff_mode: "ask_user_first",
            },
          },
        ],
        evidence_items: [
          {
            evidence_id: "ev_1",
            kind: "manual_handoff_pattern",
            window_days: 30,
            helper_actor_ids: ["actor_helper_1"],
            numerator: 4,
            denominator: 5,
            summary: "4 of 5 release tasks required manual handoff in 30 days.",
          },
        ],
        unchanged_guarantees: [
          { code: "history_preserved" },
          { code: "memory_isolated" },
          { code: "single_helper_direct_preserved" },
        ],
        out_of_scope_followups: [],
        stale: false,
        created_at: "2026-12-13T08:00:00Z",
        expires_at: "2026-12-16T08:00:00Z",
      },
    });
  }
  if (endpoint === "/api/agent/v1/crew/dry-run") {
    return Response.json({
      dispatched: false,
      sample_request: "Prepare weekly release notes and check risks",
      before_route: {
        mode: "single_helper",
        summary: "Starts with one helper without a dedicated review role.",
        steps: [
          {
            actor_id: "actor_helper_1",
            display_name: "Writer",
            label: "Writer handles the whole request directly.",
          },
        ],
      },
      after_route: {
        mode: "crew_scenario",
        scenario_key: "release_review",
        scenario_name: "Release Review",
        summary: "Writer drafts first and confirms with you before handoff.",
        steps: [
          {
            actor_id: "actor_helper_1",
            display_name: "Writer",
            role_kind: "coordinator",
            handoff_mode: "ask_user_first",
            label:
              "Writer drafts the release notes and asks you before handoff.",
          },
        ],
      },
      single_helper_direct_preserved: true,
      unchanged_guarantees: [
        { code: "history_preserved" },
        { code: "memory_isolated" },
        { code: "single_helper_direct_preserved" },
      ],
    });
  }
  if (endpoint === "/api/agent/v1/crew/resolve") {
    return Response.json({
      route_mode: "single_helper_direct",
      crew_state_version: 1,
      single_helper_direct_preserved: true,
      role_plan: [],
    });
  }
  if (
    endpoint === "/api/agent/v1/sidebar" ||
    endpoint.startsWith("/api/agent/v1/sidebar/")
  ) {
    return Response.json({
      sort_mode: "default",
      pinned_order: ["room_one"],
      manual_order: [],
      custom_sections: [
        {
          id: "sec_life",
          name: "Daily Life",
          room_ids: ["room_one"],
          collapsed: false,
          rooms: [
            {
              room_id: "room_one",
              name: "Daily Ops",
              kind: "group",
              pinned: false,
            },
          ],
        },
      ],
      collapsed_sections: {},
      pinned_rooms: [],
      ungrouped_rooms: [
        {
          room_id: "room_direct_1",
          name: "Life Coach",
          kind: "direct",
          direct_agent_actor_id: "actor_agent_1",
          pinned: false,
        },
      ],
      updated_at: "2026-12-13T10:00:00Z",
      ...(endpoint !== "/api/agent/v1/sidebar"
        ? {
            affected_section_id: "sec_life",
            resolved_room_ids: ["room_one"],
          }
        : {}),
    });
  }
  if (endpoint === "/api/agent/v1/inbox/needs-you") {
    return Response.json({
      generated_at: "2026-12-14T10:00:00Z",
      counts: { needs_you: 1, waiting: 0, snoozed: 0 },
      decisions: [
        {
          decision_id: "dec_example_1",
          message_id: "message_one",
          room_id: "room_one",
          room_name: "Ops",
          room_kind: "room",
          created_at: "2026-12-14T09:50:00Z",
          snoozed: false,
          room_member_decision_allowed: false,
          card_kind: "cli_action_confirmation",
          card_title: "Confirm room.delete",
          card_status: "pending",
        },
      ],
      waiting_work_items: [],
      herdr_terminals: [],
      due_tracking_items: [],
      decisions_read_only_note:
        "Pending decisions are read-only for Agents and must be approved or denied by the Human in the UI.",
    });
  }
  if (endpoint === "/api/agent/v1/inbox/needs-you/snooze") {
    const body = (await request.json()) as {
      item_kind: string;
      item_id: string;
      snoozed_until: string;
    };
    return Response.json({
      item_kind: body.item_kind,
      item_id: body.item_id,
      snoozed: true,
      snoozed_until: body.snoozed_until,
    });
  }
  if (endpoint === "/api/agent/v1/inbox/needs-you/unsnooze") {
    const body = (await request.json()) as {
      item_kind: string;
      item_id: string;
    };
    return Response.json({
      item_kind: body.item_kind,
      item_id: body.item_id,
      snoozed: false,
    });
  }
  if (
    endpoint === "/api/agent/v1/rooms/get" ||
    endpoint === "/api/agent/v1/rooms/update" ||
    endpoint === "/api/agent/v1/rooms/archive"
  ) {
    const body = (await request.json()) as {
      room_id?: string;
      name?: string;
      description?: string;
      archived?: boolean;
    };
    const archived = body.archived === true;
    return Response.json({
      id: body.room_id ?? "room_one",
      tenant_id: "tenant_one",
      name: body.name ?? "Ops",
      ...(body.description !== undefined
        ? { description: body.description }
        : {}),
      kind: "room",
      archived,
      ...(archived ? { archived_at: "2026-12-14T10:05:00Z" } : {}),
      created_at: "2026-12-10T08:00:00Z",
      updated_at: "2026-12-14T10:05:00Z",
    });
  }
  if (endpoint === "/api/agent/v1/rooms/delete") {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_room_del_1",
      room_id: "room_one",
      message_id: "msg_room_del_1",
      expires_at: "2026-12-14T10:15:00Z",
      action_code: "room.delete",
      action_summary: 'Permanently delete Room "Old Project" (room_old_1)',
    });
  }
  if (endpoint === "/api/agent/v1/messages/pins/list") {
    const body = (await request.json()) as { room_id?: string };
    return Response.json({
      room_id: body.room_id ?? "room_one",
      items: [
        {
          message_id: "message_one",
          room_id: body.room_id ?? "room_one",
          room_seq: 12,
          body: "Pinned release checklist",
          message_kind: "conversation",
          author: {
            id: "actor_human_1",
            kind: "human",
            display_name: "Alice",
          },
          pinned_by_actor_id: "actor_human_1",
          pinned_at: "2026-12-14T09:00:00Z",
          created_at: "2026-12-14T08:50:00Z",
        },
      ],
    });
  }
  if (
    endpoint === "/api/agent/v1/messages/pin" ||
    endpoint === "/api/agent/v1/messages/unpin"
  ) {
    const body = (await request.json()) as {
      room_id?: string;
      message_id: string;
    };
    return Response.json({
      room_id: body.room_id ?? "room_one",
      message_id: body.message_id,
      pinned: endpoint === "/api/agent/v1/messages/pin",
    });
  }
  if (endpoint === "/api/agent/v1/wiki/status") {
    return Response.json({
      id: "wiki_example_1",
      tenant_id: "tenant_one",
      owner_actor_id: "actor_human_1",
      published_generation: 5,
      state: "idle",
      latest_refresh_id: "wref_example_1",
      current_revision_id: "wrev_example_5",
      created_at: "2026-12-01T08:00:00Z",
      updated_at: "2026-12-14T10:00:00Z",
    });
  }
  if (endpoint === "/api/agent/v1/wiki/refresh") {
    return Response.json(
      { outcome: "accepted", refresh_id: "wref_example_2" },
      { status: 202 },
    );
  }
  if (endpoint === "/api/agent/v1/wiki/preview") {
    return Response.json({
      wiki_state: "refreshing",
      refresh_id: "wref_example_1",
      preview_revision: 1,
      pages: [
        {
          page_key: "projects/lingerx",
          markdown: "# LingerX\nPreview content.",
          bytes: 26,
        },
      ],
      truncated: false,
    });
  }
  if (endpoint === "/api/agent/v1/wiki/graph") {
    return Response.json({
      available: true,
      content_type: "text/html; charset=utf-8",
      bytes: 128,
      sha256: "a".repeat(64),
      html_included: false,
    });
  }
  if (endpoint === "/api/agent/v1/wiki/related") {
    return Response.json({
      mode: "semantic",
      source_page_key: "projects/lingerx",
      items: [
        {
          page_key: "adrs/cli-parity",
          document_id: "doc_wiki_2",
          collection: "adrs",
          title: "CLI Parity Architecture",
          summary: "Thin Agent API facade guidelines.",
          similarity: 0.92,
          match_mode: "semantic",
        },
      ],
    });
  }
  if (endpoint === "/api/agent/v1/wiki/annotations") {
    if (request.method === "GET") {
      return Response.json({
        items: [
          {
            id: "wanno_example_1",
            tenant_id: "tenant_one",
            owner_actor_id: "actor_human_1",
            page_key: "projects/lingerx",
            kind: "pinned_fact",
            target_section: "Architecture",
            content: "Always keep CLI parity synchronized.",
            created_by_actor_id: "actor_human_1",
            created_at: "2026-12-14T09:00:00Z",
            updated_at: "2026-12-14T09:00:00Z",
          },
        ],
      });
    }
    const body = (await request.json()) as {
      page_key: string;
      kind: string;
      target_section?: string;
      content: string;
    };
    return Response.json(
      {
        id: "wanno_example_2",
        tenant_id: "tenant_one",
        owner_actor_id: "actor_human_1",
        page_key: body.page_key,
        kind: body.kind,
        target_section: body.target_section ?? "",
        content: body.content,
        created_by_actor_id: "actor_human_1",
        created_at: "2026-12-14T10:00:00Z",
        updated_at: "2026-12-14T10:00:00Z",
      },
      { status: 201 },
    );
  }
  if (endpoint === "/api/agent/v1/wiki/annotations/update") {
    const body = (await request.json()) as {
      annotation_id: string;
      kind?: string;
      target_section?: string;
      content?: string;
    };
    return Response.json({
      id: body.annotation_id,
      tenant_id: "tenant_one",
      owner_actor_id: "actor_human_1",
      page_key: "projects/lingerx",
      kind: body.kind ?? "pinned_fact",
      target_section: body.target_section ?? "Architecture",
      content: body.content ?? "Updated pinned fact.",
      created_by_actor_id: "actor_human_1",
      created_at: "2026-12-14T09:00:00Z",
      updated_at: "2026-12-14T10:05:00Z",
    });
  }
  if (endpoint === "/api/agent/v1/wiki/annotations/delete") {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_wanno_del_1",
      room_id: "room_one",
      message_id: "msg_wanno_del_1",
      expires_at: "2026-12-14T10:15:00Z",
      action_code: "wiki.annotations.delete",
      action_summary:
        'Delete pinned_fact annotation wanno_example_1 on Wiki page "projects/lingerx"',
    });
  }
  if (endpoint === "/api/agent/v1/wiki/memory") {
    return Response.json({
      items: [
        {
          id: "memory_0123456789abcdef01234567",
          kind: "meeting",
          path: "timeline/meetings/2026-12-14-parity.md",
          title: "CLI Parity Sync",
          summary: "Aligned on Personal Wiki CLI coverage.",
          updated_at: "2026-12-14T10:00:00Z",
          date: "2026-12-14",
          content: "",
        },
      ],
      next_cursor: "cur_next_1",
    });
  }
  if (endpoint === "/api/agent/v1/wiki/memory/get") {
    const body = (await request.json()) as { entry_id: string };
    return Response.json({
      id: body.entry_id,
      kind: "meeting",
      path: "timeline/meetings/2026-12-14-parity.md",
      title: "CLI Parity Sync",
      summary: "Aligned on Personal Wiki CLI coverage.",
      updated_at: "2026-12-14T10:00:00Z",
      date: "2026-12-14",
      content: "# CLI Parity Sync\nShipped Personal Wiki CLI parity.",
    });
  }
  if (endpoint === "/api/agent/v1/library/gallery") {
    return Response.json({
      items: [
        {
          document_version_id: "doc_ver_example_1",
          document_id: "doc_example_1",
          message_id: "msg_example_1",
          room_id: "room_one",
          room_name: "Design Studio",
          filename: "hero-banner.png",
          media_type: "image/png",
          size_bytes: 245760,
          sha256:
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          image_width: 1024,
          image_height: 768,
          origin: "generated",
          author: {
            id: "actor_agent_1",
            kind: "agent",
            display_name: "Linger",
          },
          created_at: "2026-12-14T10:00:00Z",
        },
      ],
      total_count: 1,
      hidden_count: 0,
      rooms: [
        {
          id: "room_one",
          name: "Design Studio",
          image_count: 1,
        },
      ],
      has_more: false,
    });
  }
  if (endpoint === "/api/agent/v1/library/gallery/hide") {
    const body = (await request.json()) as { document_version_id: string };
    return Response.json({
      document_version_id: body.document_version_id,
      hidden: true,
    });
  }
  if (endpoint === "/api/agent/v1/library/gallery/restore") {
    const body = (await request.json()) as { document_version_id: string };
    return Response.json({
      document_version_id: body.document_version_id,
      restored: true,
    });
  }
  if (endpoint === "/api/agent/v1/library/gallery/restore-all") {
    return Response.json({
      restored_count: 2,
    });
  }
  if (endpoint === "/api/agent/v1/library/gallery/clear") {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_gal_clear_1",
      room_id: "room_one",
      message_id: "msg_gal_clear_1",
      expires_at: "2026-12-14T10:15:00Z",
      action_code: "gallery.clear",
      action_summary:
        "Soft-hide 1 visible Library Gallery image (origin=generated); reversible via restore-all",
    });
  }
  if (endpoint === "/api/agent/v1/meetings/memo") {
    if (request.method === "GET") {
      return Response.json({
        capture_id: "capture_one",
        memo_markdown: "Private meeting notes",
        version: 1,
        updated_at: "2026-12-14T10:00:00Z",
        state_version: "mmemo1:1:1797242400000000000",
      });
    }
    const body = (await request.json()) as {
      capture_id: string;
      memo_markdown: string;
    };
    return Response.json({
      capture_id: body.capture_id,
      memo_markdown: body.memo_markdown,
      version: 2,
      updated_at: "2026-12-14T10:05:00Z",
      state_version: "mmemo1:2:1797242700000000000",
    });
  }
  if (
    endpoint === "/api/agent/v1/meetings/transcript" ||
    endpoint === "/api/agent/v1/meetings/transcript/edits"
  ) {
    return Response.json({
      capture_id: "capture_one",
      revision_version: 1,
      updated_at: "2026-12-14T10:05:00Z",
      base_offset_ms: 0,
      has_edits: true,
      state_version: "mtrans1:1:1797242700000000000",
      segments: [
        {
          id: "seg_1",
          source_segment_ids: ["seg_1"],
          start_offset_ms: 0,
          end_offset_ms: 4200,
          speaker_id: "speaker_0",
          speaker_name: "Alice Chen",
          speaker_is_self: false,
          text: "Corrected transcript line",
          edited: true,
        },
      ],
      speakers: [
        {
          speaker_id: "speaker_0",
          fallback_label: "Speaker 1",
          display_name: "Alice Chen",
          is_self: false,
          segment_count: 1,
          updated_at: "2026-12-14T10:05:00Z",
        },
      ],
      rendered_markdown: "**Alice Chen**: Corrected transcript line",
    });
  }
  if (endpoint === "/api/agent/v1/meetings/speakers/set") {
    const body = (await request.json()) as {
      capture_id: string;
      speaker_id: string;
      display_name: string;
    };
    return Response.json({
      capture_id: body.capture_id,
      speaker: {
        speaker_id: body.speaker_id,
        fallback_label: "Speaker 1",
        display_name: body.display_name,
        is_self: false,
        segment_count: 1,
        updated_at: "2026-12-14T10:05:00Z",
      },
      state_version: `mspk1:${body.speaker_id}:0123456789abcdef`,
    });
  }
  if (endpoint === "/api/agent/v1/meetings/speakers/delete") {
    const body = (await request.json()) as {
      capture_id: string;
      speaker_id: string;
    };
    return Response.json({
      capture_id: body.capture_id,
      speaker_id: body.speaker_id,
      deleted: true,
    });
  }
  if (endpoint === "/api/agent/v1/meetings/hide") {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_mtg_hide_1",
      room_id: "room_one",
      message_id: "msg_mtg_hide_1",
      expires_at: "2026-12-14T10:15:00Z",
      action_code: "meetings.hide",
      action_summary: "Hide meeting capture_one from your Meetings view",
    });
  }
  if (endpoint === "/api/agent/v1/meetings/preferences") {
    if (request.method === "GET") {
      return Response.json({
        auto_summarize_meetings: true,
        default_template_id: "auto",
        default_length_mode: "standard",
        auto_format_preference: {
          instructions: "Highlight decisions first.",
          variables: ["meeting_title"],
        },
        allowed_template_variables: [
          "meeting_title",
          "meeting_date",
          "attendees",
          "duration",
          "length_mode",
          "output_language",
          "memo_outline",
        ],
        updated_at: "2026-12-14T10:00:00Z",
        state_version: "mpref1:0123456789abcdef",
      });
    }
    const body = (await request.json()) as {
      auto_summarize_meetings?: boolean;
      default_template_id?: string;
      default_length_mode?: string;
    };
    return Response.json({
      auto_summarize_meetings: body.auto_summarize_meetings ?? true,
      default_template_id: body.default_template_id ?? "decisions_actions",
      default_length_mode: body.default_length_mode ?? "concise",
      auto_format_preference: {
        instructions: "",
        variables: [],
      },
      allowed_template_variables: [
        "meeting_title",
        "meeting_date",
        "attendees",
        "duration",
        "length_mode",
        "output_language",
        "memo_outline",
      ],
      updated_at: "2026-12-14T10:05:00Z",
      state_version: "mpref1:fedcba9876543210",
    });
  }
  if (endpoint === "/api/agent/v1/meetings/templates") {
    const sampleTemplate = {
      id: "mstpl_example_1",
      slug: "weekly_standup",
      is_builtin: false,
      is_favorite: false,
      name: { en: "Weekly Standup", zh_cn: "" },
      description: { en: "Team sync summary.", zh_cn: "" },
      sections: [
        { key: "decisions", heading_en: "Decisions", guidance: "Key calls" },
      ],
      prompt_instructions: "",
      allowed_variables: ["meeting_title"],
      default_length_mode: "concise",
      created_at: "2026-12-14T10:00:00Z",
      updated_at: "2026-12-14T10:00:00Z",
      state_version: "mtpl1:mstpl_example_1:0123456789abcdef",
    };
    if (request.method === "GET") {
      return Response.json({
        items: [
          {
            id: "auto",
            slug: "auto",
            is_builtin: true,
            is_favorite: false,
            name: { en: "Auto", zh_cn: "\u81ea\u52a8" },
            description: {
              en: "Automatically selects structure.",
              zh_cn: "\u81ea\u52a8\u9009\u62e9\u7ed3\u6784\u3002",
            },
            sections: [],
            prompt_instructions: "",
            allowed_variables: ["meeting_title"],
            default_length_mode: "standard",
            state_version: "mtpl1:auto:0123456789abcdef",
          },
          sampleTemplate,
        ],
        series_defaults: [
          {
            calendar_series_id: "cal_weekly_eng",
            template_id: "decisions_actions",
            length_mode: "concise",
            updated_at: "2026-12-14T10:00:00Z",
            state_version: "mser1:0123456789ab:0123456789abcdef",
          },
        ],
        allowed_template_variables: [
          "meeting_title",
          "meeting_date",
          "attendees",
          "duration",
          "length_mode",
          "output_language",
          "memo_outline",
        ],
        state_version: "mtpls1:0123456789abcdef",
      });
    }
    return Response.json(sampleTemplate, { status: 201 });
  }
  if (
    endpoint.startsWith("/api/agent/v1/meetings/templates/") &&
    endpoint.endsWith("/favorite")
  ) {
    const templateId = decodeURIComponent(
      endpoint.slice(
        "/api/agent/v1/meetings/templates/".length,
        endpoint.length - "/favorite".length,
      ),
    );
    const body = (await request.json()) as { is_favorite: boolean };
    return Response.json({
      id: templateId,
      slug: templateId,
      is_builtin: templateId === "one_on_one",
      is_favorite: body.is_favorite,
      name: { en: "1:1", zh_cn: "\u4e00\u5bf9\u4e00" },
      description: {
        en: "One-on-one sync.",
        zh_cn: "\u4e00\u5bf9\u4e00\u6c9f\u901a\u3002",
      },
      sections: [],
      prompt_instructions: "",
      allowed_variables: ["meeting_title"],
      default_length_mode: "standard",
      state_version: `mtpl1:${templateId}:fedcba9876543210`,
    });
  }
  if (endpoint.startsWith("/api/agent/v1/meetings/templates/")) {
    const templateId = decodeURIComponent(
      endpoint.slice("/api/agent/v1/meetings/templates/".length),
    );
    if (request.method === "DELETE") {
      return Response.json({
        status: "pending_confirmation",
        approval_request_id: "dec_mtg_tpl_del_1",
        room_id: "room_one",
        message_id: "msg_mtg_tpl_del_1",
        expires_at: "2026-12-14T10:15:00Z",
        action_code: "meetings.templates.delete",
        action_summary: `Permanently delete custom meeting summary template ${templateId}`,
      });
    }
    return Response.json({
      id: templateId,
      slug: "weekly_standup",
      is_builtin: false,
      is_favorite: false,
      name: { en: "Updated Weekly Standup", zh_cn: "" },
      description: { en: "Team sync summary.", zh_cn: "" },
      sections: [],
      prompt_instructions: "",
      allowed_variables: ["meeting_title"],
      default_length_mode: "concise",
      created_at: "2026-12-14T10:00:00Z",
      updated_at: "2026-12-14T10:05:00Z",
      state_version: `mtpl1:${templateId}:fedcba9876543210`,
    });
  }
  if (endpoint.startsWith("/api/agent/v1/meetings/series-defaults/")) {
    const seriesId = decodeURIComponent(
      endpoint.slice("/api/agent/v1/meetings/series-defaults/".length),
    );
    if (request.method === "DELETE") {
      return Response.json({
        calendar_series_id: seriesId,
        deleted: true,
      });
    }
    const body = (await request.json()) as {
      template_id: string;
      length_mode?: string;
    };
    return Response.json({
      calendar_series_id: seriesId,
      template_id: body.template_id,
      length_mode: body.length_mode ?? "concise",
      updated_at: "2026-12-14T10:05:00Z",
      state_version: "mser1:0123456789ab:fedcba9876543210",
    });
  }
  if (endpoint === "/api/agent/v1/library/documents/search") {
    return Response.json({
      items: [
        {
          id: "document_one",
          title: "Quarterly Budget Plan",
          format: "blocknote",
          representation_format: "markdown",
          size_bytes: 4096,
          updated_at: "2026-12-30T10:00:00Z",
          owner: { id: "actor_human_1", kind: "human", display_name: "Alice" },
          creator: {
            id: "actor_human_1",
            kind: "human",
            display_name: "Alice",
          },
          from: [
            {
              binding_kind: "room",
              context_id: "room_one",
              label: "Finance",
            },
          ],
          capabilities: {
            read: true,
            write: true,
            manage: true,
            delete: true,
            can_restore: true,
            duplicate: true,
            export: true,
            comment: true,
            use_as_context: true,
          },
          search_match: {
            body_index_status: "ready",
            body_snippet: "...quarterly budget forecast...",
          },
        },
      ],
      has_more: false,
    });
  }
  if (endpoint === "/api/agent/v1/library/storage/summary") {
    return Response.json({
      active_documents_count: 12,
      active_logical_bytes: 204800,
      active_unique_bytes: 163840,
      owned: {
        documents_count: 10,
        logical_bytes: 184320,
        unique_bytes: 147456,
      },
      shared: {
        documents_count: 2,
        logical_bytes: 20480,
        unique_bytes: 16384,
      },
      trash_documents_count: 2,
      trash_reclaimable_bytes: 12288,
      trash_logical_bytes: 16384,
      trash_snapshot_token:
        "trash_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      top_large_documents: [
        {
          id: "document_one",
          title: "Quarterly Budget Plan",
          format: "blocknote",
          representation_format: "markdown",
          size_bytes: 40960,
          updated_at: "2026-12-30T10:00:00Z",
          owner: { id: "actor_human_1", kind: "human", display_name: "Alice" },
          scope: "owned",
          capabilities: { delete: true, can_restore: true },
        },
      ],
      by_owner: [
        {
          owner: { id: "actor_human_1", kind: "human", display_name: "Alice" },
          scope: "owned",
          documents_count: 10,
          logical_bytes: 184320,
          unique_bytes: 147456,
        },
      ],
    });
  }
  if (endpoint === "/api/agent/v1/library/trash") {
    return Response.json({
      items: [
        {
          id: "document_one",
          title: "Old Draft",
          format: "blocknote",
          representation_format: "markdown",
          owner: { id: "actor_human_1", kind: "human", display_name: "Alice" },
          size_bytes: 8192,
          trashed_at: "2026-12-30T09:00:00Z",
        },
      ],
      total_count: 1,
      reclaimable_bytes: 8192,
      logical_bytes: 8192,
      snapshot_token:
        "trash_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      has_more: false,
    });
  }
  if (endpoint === "/api/agent/v1/library/trash/move") {
    return Response.json({
      succeeded: ["document_one"],
      already_trashed: [],
      failed: [],
      state_version:
        "ltrashv1:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    });
  }
  if (endpoint === "/api/agent/v1/library/trash/restore") {
    return Response.json({
      document_id: "document_one",
      restored: true,
      state_version:
        "ltrashv1:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
    });
  }
  if (endpoint === "/api/agent/v1/library/trash/purge") {
    return Response.json({
      status: "pending_confirmation",
      approval_request_id: "dec_docs_trash_purge_1",
      room_id: "room_one",
      message_id: "msg_docs_trash_purge_1",
      expires_at: "2026-12-30T10:15:00Z",
      action_code: "docs.trash.purge",
      action_summary:
        "Permanently purge 1 eligible Document(s) from all Library Trash Documents",
    });
  }
  const sawMock = await studioAlchemyWidgetsMockResponse(endpoint, request);
  if (sawMock) return sawMock;
  return await briefingMockResponse(endpoint, request);
}
