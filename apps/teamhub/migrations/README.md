# Fork migration history

The migration target is this fork's database history. Versions `00866` through
`00869` identify proactive rule records, proactive mandates, Local Computer
wake authority, and message pins; version `00901` identifies group Room Agent
mention routing; version `00903` identifies proactive task subscriptions; and
version `00922` identifies Local AI Lab benchmark submissions, Privacy Router
settings, and Compute Mesh preferences. Their filenames and SQL remain immutable.

The upstream migrations below enter the fork as new forward migrations. Each
import preserves the upstream filename suffix, SQL bytes, and relative order.
The sequence keeps the removal of scanned-document fields before the Memory
whitelist function that uses the resulting schema.

| Upstream version | Fork version | Migration                                  |
| ---------------- | ------------ | ------------------------------------------ |
| 00866            | 00870        | date_wiki_sessions_by_session              |
| 00867            | 00871        | capture_quick_notes                        |
| 00868            | 00872        | record_local_run_turns                     |
| 00869            | 00873        | retire_holistic_context_skill              |
| 00870            | 00874        | quiet_proactive_tasks                      |
| 00871            | 00875        | drop_scanned_document_texts                |
| 00872            | 00876        | memory_raw_follows_wiki_whitelist          |
| 00873            | 00877        | claim_voice_transcript_epochs              |
| 00874            | 00878        | local_computer_model_snapshots             |
| 00875            | 00879        | key_mail_wiki_sources_by_mailbox           |
| 00876            | 00880        | bind_gmail_canvas_drafts                   |
| 00877            | 00881        | mail_canvas_delivery                       |
| 00878            | 00882        | meeting_summary_label                      |
| 00879            | 00883        | reimport_outlook_mail_by_sent_folder       |
| 00880            | 00884        | name_default_delegate_linger               |
| 00881            | 00885        | use_delegate_display_name_in_instructions  |
| 00882            | 00886        | routine_interval_minutes                   |
| 00883            | 00887        | wiki_refresh_failure_codes                 |
| 00884            | 00888        | allow_antigravity_local_runtime            |
| 00885            | 00889        | web_search                                 |
| 00886            | 00890        | outlook_calendar_listener                  |
| 00887            | 00891        | direct_chat_mentions_its_agent             |
| 00888            | 00892        | voice_stop_reconcile_failures              |
| 00889            | 00893        | message_human_waiting                      |
| 00890            | 00894        | feishu_mail                                |
| 00891            | 00895        | another_me_background_failures             |
| 00892            | 00896        | meta_chat_preempts                         |
| 00893            | 00897        | transcript_only_captures                   |
| 00894            | 00898        | room_handoff_reports                       |
| 00895            | 00899        | runtime_local_computers                    |
| 00896            | 00900        | message_continues                          |
| 00897            | 00902        | drop_agent_templates                       |
| 00898            | 00904        | voice_settings                             |
| 00899            | 00905        | connected_app_write_policy                 |
| 00900            | 00906        | local_computer_app_grants                  |
| 00901            | 00907        | run_status_visibility                      |
| 00902            | 00908        | migrate_agent_avatars_to_animal_icons      |
| 00903            | 00909        | paired_phones                              |
| 00904            | 00910        | voice_session_client                       |
| 00905            | 00911        | mobile_relay_nodes                         |
| 00906            | 00912        | paired_phone_push_preferences              |
| 00907            | 00913        | mobile_preview_handoff_repair              |
| 00908            | 00914        | mobile_relay_nodes_public_only             |
| 00909            | 00915        | proactive_pending_wake_deliver_at          |
| 00910            | 00916        | agent_follows_another_me_runtime           |
| 00911            | 00917        | context_restart_state                      |
| 00912            | 00918        | voice_tts                                  |
| 00913            | 00919        | message_team_protocol_snapshot             |
| 00914            | 00920        | finalized_meetings_title                   |
| 00915            | 00921        | voice_session_closing_unlock               |
| 00916            | 00927        | migrate_agent_avatars_to_curated_24        |
| 00917            | 00933        | personal_profile_activity_sync             |
| 00918            | 00945        | local_computer_kit_update_snapshots        |
| 00919            | 00954        | document_publication_groups                |
| 00920            | 00967        | room_channel_kind                          |
| 00921            | 00968        | im_channel_bindings                        |
| 00922            | 00970        | migrate_agent_avatars_to_music             |
| 00923            | 00971        | mobile_relay_settings                      |
| 00924            | 00973        | rerun_agent_avatar_music_migration         |
| 00925            | 01018        | allow_detached_phone_sessions              |
| 00926            | 01019        | openai_live_key                            |
| 00927            | 01020        | web_access_cleanup_and_settings            |
| 00930            | 01027        | command_replays_completed_rate_limit_index |
| 00931            | 01036        | account_generation_language                |
| 00932            | 01037        | personal_profile_revision_language         |
| 00933            | 01038        | meeting_summary_inputs                     |
| 00934            | 01039        | tracking_follow_up                         |
| 00935            | 01040        | tracking_notifications                     |
| 00936            | 01041        | background_run_retry_backoff               |
| 00937            | 01052        | allow_acp_local_runtime                    |
| 00938            | 01053        | channel_session_lifecycle                  |
| 00939            | 01054        | channel_plugin_identifiers                 |
| 00940            | 01055        | computer_plugin_inventory                  |
| 00941            | 01063        | memory_report_subjects                     |
| 00942            | 01066        | mobile_push_modes_and_preview_key          |
| 00943            | 01067        | context_prompt_delivery_state              |

Narrow fork live-upgrade exception to `docs/upstream-sync.md` §3.1: unpublished
migration `01052_allow_acp_local_runtime.sql` retains the five fork-only local
runtimes (`gemini`, `cursor`, `opencode`, `hermes`, `dsh`) already permitted by
`01034_allow_dsh_local_runtime.sql` alongside upstream `acp` on
`agent_registrations_placement_check`. Keeping upstream `00937`'s 5-runtime
list verbatim would cause PostgreSQL's immediate `ADD CONSTRAINT ... CHECK`
validation to fail live Goose upgrades on existing fork databases that already
contain non-revoked fork runtime rows (and reject concurrent writes before
`01056` runs).

Migration `01056` (`preserve_fork_local_runtimes_and_channels`) adds `acp` to
the fork-only constraints `agent_registrations_pending_runtime_switch_check`,
`system_model_routes_runtime_type_check`, and
`local_computer_subscription_accounts_runtime_check`, idempotently asserts the
10-runtime `agent_registrations_placement_check`, and widens
`im_channel_pending_revokes_provider_check` to accept `plugin.<pkg>.<channel>`
identifiers.

Migration `01042` combines the fork steering, external-trigger and Routine
folding checks from `01016` with the retry isolation added by `01041`.
Rolling back `01042` restores the upstream inbox function. Rolling back
`01041` also removes retry isolation and does not restore the fork rules.
Keep inbox writes and workers stopped during either rollback. Reapply the
forward migrations through `01042` and verify the steering, trust and retry
guards before resuming them.

This sequence supports an empty database and an existing fork database,
including one at version `00869`. Goose records numeric versions without a
filename or SQL hash, so a database migrated by upstream has a different
history even when its version number matches. Converting such a database
requires a separate, explicitly verified migration.

Verify imports against the fork target with
`bash apps/teamhub/scripts/check-migration-history.sh origin/main` from the
repository root. The build-tagged
`TestForkSchema869UpgradesToCurrentMigrations` and `TestFreshPostgresMigration`
exercise the upgrade and fresh-install paths in disposable databases.

## Phase 2 fork migration allocation

Versions through `00947` are already claimed on `main`. Parallel Phase 2
feature lanes that require new schema (`#06` pinned live widgets and `#05` life
alchemy) do not hardcode fixed placeholder numbers in advance; instead, each PR
allocates the next sequential version (`latest + 1`, starting at `00948+`) when
opening and rebasing onto `main` before merge.
