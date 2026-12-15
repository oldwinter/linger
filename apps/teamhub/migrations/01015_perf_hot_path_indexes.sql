-- +goose Up
-- Wave 1B PostgreSQL hot-path indexes, sort-order realignments, and strictly
-- redundant B-tree index cleanup (lossless L0, empirically verified via
-- PostgreSQL 17 EXPLAIN (ANALYZE, BUFFERS)):
-- 1. A-03 (agent_runtime_inputs): partial GIN expression index on
--    payload->'invocationMessageIds' and partial B-tree index on
--    source_message_id for routine cancel/folding lookups.
-- 2. A-04 (team_bot_private_messages, team_bot_private_memories): composite
--    and partial member-role indexes eliminating Seq Scans and WindowAgg sorts
--    on ListPrivateMessages, ListAllPrivateMessagesForLeakGuard, and
--    ListAllPrivateMemoriesForLeakGuard.
-- 3. A-08 (river_job, agent_run_restart_recoveries, proactive_pending_wakes,
--    webhook_endpoints, trust_peers): targeted partial indexes on polling,
--    cleanup, and coalescing hot paths.
-- 4. A-09 (enterprise_audit_events): realign secondary indexes from unused
--    occurred_at DESC to queried chain_seq DESC and drop the unused
--    enterprise_audit_events_org_occurred_idx.
-- 5. A-22 (room_reminders, agent_run_restart_recoveries): add Quiet Automation
--    polling-upgrade sweep partial index and optimize idx_restart_recoveries_due
--    to (next_eligible_at ASC NULLS FIRST) WHERE recovery_state = 'scheduled'.
-- 6. A-19 (enterprise_inference_tokens): composite (org_id, created_at DESC,
--    id DESC) index for org-wide token listing.
-- 7. A-07: drop 11 strictly redundant duplicate / left-prefix B-tree indexes
--    covered by existing PRIMARY KEY or UNIQUE indexes with identical WHERE
--    predicates. Intentionally preserves public.webhook_deliveries_rate_limit_idx.

-- A-03: agent_runtime_inputs routine message lookup indexes
CREATE INDEX IF NOT EXISTS agent_runtime_inputs_invocation_msg_ids_gin_idx
    ON public.agent_runtime_inputs USING gin ((payload -> 'invocationMessageIds'))
    WHERE jsonb_typeof(payload -> 'invocationMessageIds') = 'array'::text;

CREATE INDEX IF NOT EXISTS agent_runtime_inputs_source_message_id_idx
    ON public.agent_runtime_inputs (source_message_id)
    WHERE source_message_id IS NOT NULL;

-- A-04: team_bot_private_messages and team_bot_private_memories indexes
CREATE INDEX IF NOT EXISTS team_bot_private_messages_bot_created_idx
    ON public.team_bot_private_messages (tenant_id, team_bot_id, member_account_id, created_at DESC, id DESC)
    WHERE sender_role = 'member'::text;

CREATE INDEX IF NOT EXISTS team_bot_private_messages_member_created_idx
    ON public.team_bot_private_messages (tenant_id, team_bot_id, member_account_id, created_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS team_bot_private_memories_bot_updated_idx
    ON public.team_bot_private_memories (tenant_id, team_bot_id, member_account_id, updated_at DESC, id DESC);

-- A-08: missing partial/composite indexes on polling, cleanup & coalescing paths
CREATE INDEX IF NOT EXISTS river_job_proactive_event_coalesce_idx
    ON public.river_job (
        (args -> 'event' ->> 'tenant_id'),
        (args -> 'event' ->> 'owner_actor_id'),
        (args -> 'event' ->> 'source'),
        (args -> 'event' ->> 'external_id'),
        created_at ASC,
        id ASC
    )
    WHERE kind = 'proactive.event'::text
      AND state IN ('available'::public.river_job_state, 'scheduled'::public.river_job_state);

CREATE INDEX IF NOT EXISTS idx_restart_recoveries_manual_expiry
    ON public.agent_run_restart_recoveries (last_activity_at)
    WHERE recovery_state IN (
        'stale_manual_only'::text,
        'suppressed_manual_quit'::text,
        'suppressed_disabled'::text,
        'cap_exhausted'::text
    );

CREATE INDEX IF NOT EXISTS idx_restart_recoveries_auto_resumed
    ON public.agent_run_restart_recoveries (resumed_run_id)
    WHERE recovery_state = 'resumed'::text
      AND recovery_origin = 'auto_restart'::text
      AND resumed_run_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS proactive_pending_wakes_agent_undelivered_idx
    ON public.proactive_pending_wakes (tenant_id, agent_actor_id)
    WHERE delivered_at IS NULL;

CREATE INDEX IF NOT EXISTS proactive_pending_wakes_routine_undelivered_idx
    ON public.proactive_pending_wakes (fired_routine_id)
    WHERE delivered_at IS NULL
      AND fired_routine_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS webhook_endpoints_tenant_target_agent_idx
    ON public.webhook_endpoints (tenant_id, target_agent_id)
    WHERE target_agent_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS trust_peers_pending_remote_host_idx
    ON public.trust_peers (tenant_id, peer_host_id)
    WHERE status = 'pending_remote_consent'::text;

-- A-09: realign enterprise_audit_events secondary indexes to chain_seq DESC
CREATE INDEX IF NOT EXISTS enterprise_audit_events_org_category_seq_idx
    ON public.enterprise_audit_events (org_id, category, chain_seq DESC);

CREATE INDEX IF NOT EXISTS enterprise_audit_events_org_actor_seq_idx
    ON public.enterprise_audit_events (org_id, actor_account_id, chain_seq DESC)
    WHERE actor_account_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS enterprise_audit_events_org_action_seq_idx
    ON public.enterprise_audit_events (org_id, action, chain_seq DESC);

DROP INDEX IF EXISTS public.enterprise_audit_events_org_occurred_idx;
DROP INDEX IF EXISTS public.enterprise_audit_events_org_category_idx;
DROP INDEX IF EXISTS public.enterprise_audit_events_org_actor_idx;
DROP INDEX IF EXISTS public.enterprise_audit_events_org_action_idx;

-- A-22: Quiet Automation sweep partial index & due-recovery index optimization
CREATE INDEX IF NOT EXISTS room_reminders_polling_upgrade_sweep_idx
    ON public.room_reminders (updated_at DESC, id ASC)
    WHERE enabled = true
      AND event_upgrade_dismissed_at IS NULL
      AND cadence_kind IN (
          'every_n_minutes'::text,
          'every_n_hours'::text,
          'cron'::text,
          'daily'::text,
          'weekly'::text
      );

DROP INDEX IF EXISTS public.idx_restart_recoveries_due;

CREATE INDEX IF NOT EXISTS idx_restart_recoveries_due
    ON public.agent_run_restart_recoveries (next_eligible_at ASC NULLS FIRST)
    WHERE recovery_state = 'scheduled'::text;

-- A-19: enterprise_inference_tokens org listing index
CREATE INDEX IF NOT EXISTS enterprise_inference_tokens_org_created_idx
    ON public.enterprise_inference_tokens (org_id, created_at DESC, id DESC);

-- A-07: drop 11 strictly redundant duplicate / left-prefix B-tree indexes
DROP INDEX IF EXISTS public.agent_skill_bindings_agent_idx;
DROP INDEX IF EXISTS public.document_placements_personal_list_idx;
DROP INDEX IF EXISTS memory_index.memory_index_sources_scope_idx;
DROP INDEX IF EXISTS public.room_routine_listeners_routine_idx;
DROP INDEX IF EXISTS public.task_execution_facts_task_idx;
DROP INDEX IF EXISTS public.task_subscriptions_routing_idx;
DROP INDEX IF EXISTS public.team_bot_private_connectors_member_idx;
DROP INDEX IF EXISTS public.voice_media_epochs_staging_prefix_idx;
DROP INDEX IF EXISTS public.agent_usage_buckets_tenant_day_idx;
DROP INDEX IF EXISTS public.enterprise_inference_usage_daily_org_date_idx;
DROP INDEX IF EXISTS public.life_flashback_dismissals_owner_date_idx;

-- +goose Down
-- Restore the 11 dropped indexes
CREATE INDEX IF NOT EXISTS life_flashback_dismissals_owner_date_idx
    ON public.life_flashback_dismissals USING btree (tenant_id, owner_actor_id, flashback_date DESC);

CREATE INDEX IF NOT EXISTS enterprise_inference_usage_daily_org_date_idx
    ON public.enterprise_inference_usage_daily USING btree (org_id, usage_date DESC);

CREATE INDEX IF NOT EXISTS agent_usage_buckets_tenant_day_idx
    ON public.agent_usage_buckets USING btree (tenant_id, bucket_day DESC);

CREATE UNIQUE INDEX IF NOT EXISTS voice_media_epochs_staging_prefix_idx
    ON public.voice_media_epochs USING btree (staging_prefix);

CREATE INDEX IF NOT EXISTS team_bot_private_connectors_member_idx
    ON public.team_bot_private_connectors USING btree (team_bot_id, member_account_id);

CREATE INDEX IF NOT EXISTS task_subscriptions_routing_idx
    ON public.task_subscriptions USING btree (tenant_id, owner_actor_id, source_type, normalized_source_key)
    WHERE (status = 'active'::text);

CREATE INDEX IF NOT EXISTS task_execution_facts_task_idx
    ON public.task_execution_facts USING btree (task_id, generation, execution_revision);

CREATE INDEX IF NOT EXISTS room_routine_listeners_routine_idx
    ON public.room_routine_listeners USING btree (routine_id);

CREATE INDEX IF NOT EXISTS memory_index_sources_scope_idx
    ON memory_index.sources USING btree (tenant_id, owner_id, agent_id, id);

CREATE INDEX IF NOT EXISTS document_placements_personal_list_idx
    ON public.document_placements USING btree (owner_human_actor_id, document_id)
    WHERE ((scope_kind = 'personal'::text) AND (node_kind = 'document'::text) AND (deleted_at IS NULL));

CREATE INDEX IF NOT EXISTS agent_skill_bindings_agent_idx
    ON public.agent_skill_bindings USING btree (agent_actor_id, skill_id);

-- Drop A-19 index
DROP INDEX IF EXISTS public.enterprise_inference_tokens_org_created_idx;

-- Restore original idx_restart_recoveries_due and drop A-22 sweep index
DROP INDEX IF EXISTS public.idx_restart_recoveries_due;

CREATE INDEX IF NOT EXISTS idx_restart_recoveries_due
    ON public.agent_run_restart_recoveries USING btree (recovery_state, next_eligible_at)
    WHERE (recovery_state = 'scheduled'::text);

DROP INDEX IF EXISTS public.room_reminders_polling_upgrade_sweep_idx;

-- Restore original A-09 enterprise_audit_events indexes and drop replacements
CREATE INDEX IF NOT EXISTS enterprise_audit_events_org_action_idx
    ON public.enterprise_audit_events USING btree (org_id, action, occurred_at DESC, chain_seq DESC);

CREATE INDEX IF NOT EXISTS enterprise_audit_events_org_actor_idx
    ON public.enterprise_audit_events USING btree (org_id, actor_account_id, occurred_at DESC, chain_seq DESC);

CREATE INDEX IF NOT EXISTS enterprise_audit_events_org_category_idx
    ON public.enterprise_audit_events USING btree (org_id, category, occurred_at DESC, chain_seq DESC);

CREATE INDEX IF NOT EXISTS enterprise_audit_events_org_occurred_idx
    ON public.enterprise_audit_events USING btree (org_id, occurred_at DESC, chain_seq DESC);

DROP INDEX IF EXISTS public.enterprise_audit_events_org_action_seq_idx;
DROP INDEX IF EXISTS public.enterprise_audit_events_org_actor_seq_idx;
DROP INDEX IF EXISTS public.enterprise_audit_events_org_category_seq_idx;

-- Drop A-08 indexes
DROP INDEX IF EXISTS public.trust_peers_pending_remote_host_idx;
DROP INDEX IF EXISTS public.webhook_endpoints_tenant_target_agent_idx;
DROP INDEX IF EXISTS public.proactive_pending_wakes_routine_undelivered_idx;
DROP INDEX IF EXISTS public.proactive_pending_wakes_agent_undelivered_idx;
DROP INDEX IF EXISTS public.idx_restart_recoveries_auto_resumed;
DROP INDEX IF EXISTS public.idx_restart_recoveries_manual_expiry;
DROP INDEX IF EXISTS public.river_job_proactive_event_coalesce_idx;

-- Drop A-04 indexes
DROP INDEX IF EXISTS public.team_bot_private_memories_bot_updated_idx;
DROP INDEX IF EXISTS public.team_bot_private_messages_member_created_idx;
DROP INDEX IF EXISTS public.team_bot_private_messages_bot_created_idx;

-- Drop A-03 indexes
DROP INDEX IF EXISTS public.agent_runtime_inputs_source_message_id_idx;
DROP INDEX IF EXISTS public.agent_runtime_inputs_invocation_msg_ids_gin_idx;
