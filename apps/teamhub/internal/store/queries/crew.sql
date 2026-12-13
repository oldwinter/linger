-- name: EnsureCrewOwnerState :exec
INSERT INTO public.crew_owner_states (tenant_id, owner_actor_id)
VALUES (sqlc.arg(tenant_id)::text, sqlc.arg(owner_actor_id)::text)
ON CONFLICT (tenant_id, owner_actor_id) DO NOTHING;

-- name: GetCrewOwnerState :one
SELECT tenant_id, owner_actor_id, state_version, proactive_enabled, snoozed_until,
       preferred_templates, declined_matter_keys, last_evaluated_evidence_fingerprint,
       last_proactive_checked_at, updated_at
FROM public.crew_owner_states
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: LockCrewOwnerState :one
SELECT tenant_id, owner_actor_id, state_version, proactive_enabled, snoozed_until,
       preferred_templates, declined_matter_keys, last_evaluated_evidence_fingerprint,
       last_proactive_checked_at, updated_at
FROM public.crew_owner_states
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
FOR UPDATE;

-- name: LockCrewOwnerStateShared :one
SELECT tenant_id, owner_actor_id, state_version, proactive_enabled, snoozed_until,
       preferred_templates, declined_matter_keys, last_evaluated_evidence_fingerprint,
       last_proactive_checked_at, updated_at
FROM public.crew_owner_states
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
FOR SHARE;

-- name: BumpCrewOwnerStateVersion :one
UPDATE public.crew_owner_states
SET state_version = state_version + 1,
    updated_at = greatest(clock_timestamp(), updated_at + interval '1 microsecond')
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
RETURNING tenant_id, owner_actor_id, state_version, proactive_enabled, snoozed_until,
          preferred_templates, declined_matter_keys, last_evaluated_evidence_fingerprint,
          last_proactive_checked_at, updated_at;

-- name: UpdateCrewOwnerPreferences :one
UPDATE public.crew_owner_states
SET proactive_enabled = sqlc.arg(proactive_enabled)::boolean,
    snoozed_until = sqlc.narg(snoozed_until)::timestamptz,
    preferred_templates = sqlc.arg(preferred_templates)::text[],
    declined_matter_keys = sqlc.arg(declined_matter_keys)::text[],
    updated_at = greatest(clock_timestamp(), updated_at + interval '1 microsecond')
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
RETURNING tenant_id, owner_actor_id, state_version, proactive_enabled, snoozed_until,
          preferred_templates, declined_matter_keys, last_evaluated_evidence_fingerprint,
          last_proactive_checked_at, updated_at;

-- name: RecordCrewProactiveCheck :exec
UPDATE public.crew_owner_states
SET last_evaluated_evidence_fingerprint = sqlc.arg(evidence_fingerprint)::text,
    last_proactive_checked_at = sqlc.arg(checked_at)::timestamptz,
    updated_at = greatest(clock_timestamp(), updated_at + interval '1 microsecond')
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: GetOwnerAnotherMePlacement :one
SELECT ar.actor_id,
       ar.computer_id,
       ar.local_runtime_type,
       ar.runtime_model,
       coalesce(lc.status, '')::text AS computer_status,
       lc.removed_at AS computer_removed_at
FROM public.agent_registrations ar
LEFT JOIN public.local_computers lc
  ON lc.computer_id = ar.computer_id
 AND lc.owner_tenant_id = ar.tenant_id
 AND lc.owner_actor_id = ar.represented_human_actor_id
WHERE ar.tenant_id = sqlc.arg(tenant_id)::text
  AND ar.represented_human_actor_id = sqlc.arg(owner_actor_id)::text
  AND ar.agent_type = 'anotherme'
  AND ar.status = 'active';

-- name: ListOwnerCrewHelpers :many
SELECT ar.actor_id,
       a.display_name,
       ar.description,
       ar.status,
       ar.avatar_key,
       ar.configuration_revision,
       ar.created_at,
       ar.updated_at
FROM public.agent_registrations ar
JOIN public.actors a
  ON a.id = ar.actor_id
 AND a.tenant_id = ar.tenant_id
WHERE ar.tenant_id = sqlc.arg(tenant_id)::text
  AND ar.created_by_actor_id = sqlc.arg(owner_actor_id)::text
  AND ar.agent_type = 'general'
  AND ar.status <> 'revoked'
ORDER BY a.display_name ASC, ar.actor_id ASC
LIMIT 200;

-- name: GetOwnerCrewHelperStatus :one
SELECT ar.actor_id,
       a.display_name,
       ar.description,
       ar.status,
       ar.agent_type,
       ar.created_by_actor_id,
       ar.avatar_key
FROM public.agent_registrations ar
JOIN public.actors a
  ON a.id = ar.actor_id
 AND a.tenant_id = ar.tenant_id
WHERE ar.tenant_id = sqlc.arg(tenant_id)::text
  AND ar.actor_id = sqlc.arg(actor_id)::text
FOR SHARE;

-- name: ListCrewEvidenceWorkItems :many
SELECT wi.id,
       wi.number,
       wi.kind,
       wi.title,
       wi.state,
       coalesce(wi.resolution, '')::text AS resolution,
       coalesce(wi.task_execution_status, '')::text AS task_execution_status,
       wi.created_at,
       wi.updated_at,
       wi.archived_at,
       coalesce(
           (
               SELECT array_agg(wia.actor_id ORDER BY wia.assigned_at ASC, wia.actor_id ASC)
               FROM public.work_item_assignments wia
               JOIN public.agent_registrations ar
                 ON ar.actor_id = wia.actor_id
                AND ar.tenant_id = wia.tenant_id
               WHERE wia.work_item_id = wi.id
                 AND wia.tenant_id = wi.tenant_id
                 AND ar.created_by_actor_id = sqlc.arg(owner_actor_id)::text
                 AND ar.agent_type = 'general'
           ),
           ARRAY[]::text[]
       )::text[] AS assignee_actor_ids
FROM public.work_items wi
WHERE wi.tenant_id = sqlc.arg(tenant_id)::text
  AND wi.created_by_actor_id = sqlc.arg(owner_actor_id)::text
  AND wi.created_at >= sqlc.arg(since)::timestamptz
ORDER BY wi.created_at DESC, wi.id DESC
LIMIT 120;

-- name: ListCrewEvidenceWorkItemActivities :many
SELECT act.id,
       act.work_item_id,
       act.kind,
       act.actor_id,
       coalesce(act.from_state, '')::text AS from_state,
       coalesce(act.to_state, '')::text AS to_state,
       coalesce(act.target_actor_id, '')::text AS target_actor_id,
       act.occurred_at
FROM public.work_item_activities act
JOIN public.work_items wi
  ON wi.id = act.work_item_id
 AND wi.tenant_id = act.tenant_id
WHERE act.tenant_id = sqlc.arg(tenant_id)::text
  AND wi.created_by_actor_id = sqlc.arg(owner_actor_id)::text
  AND act.occurred_at >= sqlc.arg(since)::timestamptz
  AND act.kind IN ('assignment_added', 'assignment_removed', 'state_transitioned')
ORDER BY act.occurred_at DESC, act.id DESC
LIMIT 200;

-- name: ListCrewEvidenceRoomHandoffs :many
SELECT rh.id,
       rh.origin_room_id,
       rh.room_id,
       rh.agent_actor_id,
       rh.state,
       rh.created_at
FROM public.room_handoffs rh
JOIN public.agent_registrations ar
  ON ar.actor_id = rh.agent_actor_id
 AND ar.tenant_id = rh.tenant_id
WHERE rh.tenant_id = sqlc.arg(tenant_id)::text
  AND rh.human_actor_id = sqlc.arg(owner_actor_id)::text
  AND ar.created_by_actor_id = sqlc.arg(owner_actor_id)::text
  AND ar.agent_type = 'general'
  AND rh.created_at >= sqlc.arg(since)::timestamptz
ORDER BY rh.created_at DESC, rh.id DESC
LIMIT 100;

-- name: ListCrewEvidenceRoutineMetadata :many
SELECT rr.id,
       coalesce(rr.mention_actor_id, '')::text AS mention_actor_id,
       coalesce(rr.cadence_kind, '')::text AS cadence_kind,
       rr.enabled,
       rr.created_at,
       rr.updated_at
FROM public.room_reminders rr
WHERE rr.tenant_id = sqlc.arg(tenant_id)::text
  AND rr.created_by_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY rr.updated_at DESC, rr.id DESC
LIMIT 100;

-- name: ListCrewEvidenceUsageSummary :many
SELECT aub.agent_actor_id,
       sum(aub.run_count)::bigint AS run_count,
       sum(aub.succeeded_count)::bigint AS succeeded_count,
       sum(aub.failed_count)::bigint AS failed_count,
       sum(aub.canceled_count)::bigint AS canceled_count
FROM public.agent_usage_buckets aub
JOIN public.agent_registrations ar
  ON ar.actor_id = aub.agent_actor_id
 AND ar.tenant_id = aub.tenant_id
WHERE aub.tenant_id = sqlc.arg(tenant_id)::text
  AND ar.created_by_actor_id = sqlc.arg(owner_actor_id)::text
  AND ar.agent_type = 'general'
  AND ar.status <> 'revoked'
  AND aub.bucket_day >= sqlc.arg(since_day)::date
GROUP BY aub.agent_actor_id
ORDER BY sum(aub.run_count) DESC, aub.agent_actor_id ASC
LIMIT 100;

-- name: ListActiveCrewGroups :many
SELECT id, tenant_id, owner_actor_id, group_key, name, template_kind, purpose_slot, focus_area,
       revision, deleted_at, created_at, updated_at
FROM public.crew_groups
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND deleted_at IS NULL
ORDER BY updated_at DESC, id ASC;

-- name: GetActiveCrewGroupByKey :one
SELECT id, tenant_id, owner_actor_id, group_key, name, template_kind, purpose_slot, focus_area,
       revision, deleted_at, created_at, updated_at
FROM public.crew_groups
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND group_key = sqlc.arg(group_key)::text
  AND deleted_at IS NULL;

-- name: GetCrewGroupByID :one
SELECT id, tenant_id, owner_actor_id, group_key, name, template_kind, purpose_slot, focus_area,
       revision, deleted_at, created_at, updated_at
FROM public.crew_groups
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: InsertCrewGroup :one
INSERT INTO public.crew_groups (
    id, tenant_id, owner_actor_id, group_key, name, template_kind, purpose_slot, focus_area, revision
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(group_key)::text,
    sqlc.arg(name)::text,
    sqlc.arg(template_kind)::text,
    sqlc.arg(purpose_slot)::text,
    sqlc.arg(focus_area)::text,
    1
)
RETURNING id, tenant_id, owner_actor_id, group_key, name, template_kind, purpose_slot, focus_area,
          revision, deleted_at, created_at, updated_at;

-- name: UpdateCrewGroup :one
UPDATE public.crew_groups
SET name = sqlc.arg(name)::text,
    template_kind = sqlc.arg(template_kind)::text,
    purpose_slot = sqlc.arg(purpose_slot)::text,
    focus_area = sqlc.arg(focus_area)::text,
    revision = revision + 1,
    deleted_at = NULL,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
RETURNING id, tenant_id, owner_actor_id, group_key, name, template_kind, purpose_slot, focus_area,
          revision, deleted_at, created_at, updated_at;

-- name: SoftDeleteCrewGroup :exec
UPDATE public.crew_groups
SET deleted_at = clock_timestamp(),
    revision = revision + 1,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: ListCrewGroupMembersByOwner :many
SELECT gm.group_id, gm.agent_actor_id, gm.added_at
FROM public.crew_group_members gm
JOIN public.crew_groups g
  ON g.id = gm.group_id
 AND g.tenant_id = gm.tenant_id
WHERE gm.tenant_id = sqlc.arg(tenant_id)::text
  AND gm.owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND g.deleted_at IS NULL
ORDER BY gm.group_id ASC, gm.added_at ASC, gm.agent_actor_id ASC;

-- name: ListCrewGroupMembersByGroup :many
SELECT group_id, agent_actor_id, added_at
FROM public.crew_group_members
WHERE group_id = sqlc.arg(group_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY added_at ASC, agent_actor_id ASC;

-- name: InsertCrewGroupMember :exec
INSERT INTO public.crew_group_members (group_id, tenant_id, owner_actor_id, agent_actor_id)
VALUES (
    sqlc.arg(group_id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(agent_actor_id)::text
)
ON CONFLICT (group_id, agent_actor_id) DO NOTHING;

-- name: DeleteCrewGroupMember :exec
DELETE FROM public.crew_group_members
WHERE group_id = sqlc.arg(group_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text;

-- name: DeleteAllCrewGroupMembers :exec
DELETE FROM public.crew_group_members
WHERE group_id = sqlc.arg(group_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: ListActiveCrewScenarios :many
SELECT id, tenant_id, owner_actor_id, scenario_key, name, template_kind, focus_area, group_id,
       entry_agent_actor_id, single_helper_direct_preserved, active_revision_id,
       revision, deleted_at, created_at, updated_at
FROM public.crew_scenarios
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND deleted_at IS NULL
ORDER BY updated_at DESC, id ASC;

-- name: GetActiveCrewScenarioByKey :one
SELECT id, tenant_id, owner_actor_id, scenario_key, name, template_kind, focus_area, group_id,
       entry_agent_actor_id, single_helper_direct_preserved, active_revision_id,
       revision, deleted_at, created_at, updated_at
FROM public.crew_scenarios
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND scenario_key = sqlc.arg(scenario_key)::text
  AND deleted_at IS NULL;

-- name: GetCrewScenarioByID :one
SELECT id, tenant_id, owner_actor_id, scenario_key, name, template_kind, focus_area, group_id,
       entry_agent_actor_id, single_helper_direct_preserved, active_revision_id,
       revision, deleted_at, created_at, updated_at
FROM public.crew_scenarios
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: InsertCrewScenario :one
INSERT INTO public.crew_scenarios (
    id, tenant_id, owner_actor_id, scenario_key, name, template_kind, focus_area,
    group_id, entry_agent_actor_id, single_helper_direct_preserved, active_revision_id, revision
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(scenario_key)::text,
    sqlc.arg(name)::text,
    sqlc.arg(template_kind)::text,
    sqlc.arg(focus_area)::text,
    sqlc.narg(group_id)::text,
    sqlc.arg(entry_agent_actor_id)::text,
    true,
    sqlc.narg(active_revision_id)::text,
    1
)
RETURNING id, tenant_id, owner_actor_id, scenario_key, name, template_kind, focus_area, group_id,
          entry_agent_actor_id, single_helper_direct_preserved, active_revision_id,
          revision, deleted_at, created_at, updated_at;

-- name: UpdateCrewScenario :one
UPDATE public.crew_scenarios
SET name = sqlc.arg(name)::text,
    template_kind = sqlc.arg(template_kind)::text,
    focus_area = sqlc.arg(focus_area)::text,
    group_id = sqlc.narg(group_id)::text,
    entry_agent_actor_id = sqlc.arg(entry_agent_actor_id)::text,
    active_revision_id = sqlc.narg(active_revision_id)::text,
    revision = revision + 1,
    deleted_at = NULL,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
RETURNING id, tenant_id, owner_actor_id, scenario_key, name, template_kind, focus_area, group_id,
          entry_agent_actor_id, single_helper_direct_preserved, active_revision_id,
          revision, deleted_at, created_at, updated_at;

-- name: ListActiveCrewScenariosByGroupID :many
SELECT id, scenario_key
FROM public.crew_scenarios
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND group_id = sqlc.arg(group_id)::text
  AND deleted_at IS NULL
ORDER BY scenario_key ASC, id ASC;

-- name: UpdateCrewScenarioActiveRevision :exec
UPDATE public.crew_scenarios
SET active_revision_id = sqlc.narg(active_revision_id)::text,
    revision = revision + 1,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND deleted_at IS NULL;

-- name: SoftDeleteCrewScenario :exec
UPDATE public.crew_scenarios
SET deleted_at = clock_timestamp(),
    revision = revision + 1,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: ListCrewScenarioRolesByOwner :many
SELECT sr.scenario_id, sr.agent_actor_id, a.display_name, sr.role_kind,
       sr.responsibility, sr.handoff_to_actor_id, sr.handoff_mode, sr.ordinal
FROM public.crew_scenario_roles sr
JOIN public.crew_scenarios sc
  ON sc.id = sr.scenario_id
 AND sc.tenant_id = sr.tenant_id
JOIN public.actors a
  ON a.id = sr.agent_actor_id
 AND a.tenant_id = sr.tenant_id
WHERE sr.tenant_id = sqlc.arg(tenant_id)::text
  AND sr.owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND sc.deleted_at IS NULL
ORDER BY sr.scenario_id ASC, sr.ordinal ASC, sr.agent_actor_id ASC;

-- name: ListCrewScenarioRolesByScenario :many
SELECT sr.scenario_id, sr.agent_actor_id, a.display_name, sr.role_kind,
       sr.responsibility, sr.handoff_to_actor_id, sr.handoff_mode, sr.ordinal
FROM public.crew_scenario_roles sr
JOIN public.actors a
  ON a.id = sr.agent_actor_id
 AND a.tenant_id = sr.tenant_id
WHERE sr.scenario_id = sqlc.arg(scenario_id)::text
  AND sr.tenant_id = sqlc.arg(tenant_id)::text
  AND sr.owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY sr.ordinal ASC, sr.agent_actor_id ASC;

-- name: UpsertCrewScenarioRole :exec
INSERT INTO public.crew_scenario_roles (
    scenario_id, tenant_id, owner_actor_id, agent_actor_id,
    role_kind, responsibility, handoff_to_actor_id, handoff_mode, ordinal
)
VALUES (
    sqlc.arg(scenario_id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(agent_actor_id)::text,
    sqlc.arg(role_kind)::text,
    sqlc.arg(responsibility)::text,
    sqlc.narg(handoff_to_actor_id)::text,
    sqlc.arg(handoff_mode)::text,
    sqlc.arg(ordinal)::integer
)
ON CONFLICT (scenario_id, agent_actor_id) DO UPDATE
SET role_kind = EXCLUDED.role_kind,
    responsibility = EXCLUDED.responsibility,
    handoff_to_actor_id = EXCLUDED.handoff_to_actor_id,
    handoff_mode = EXCLUDED.handoff_mode,
    ordinal = EXCLUDED.ordinal;

-- name: DeleteCrewScenarioRole :exec
DELETE FROM public.crew_scenario_roles
WHERE scenario_id = sqlc.arg(scenario_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text;

-- name: DeleteAllCrewScenarioRoles :exec
DELETE FROM public.crew_scenario_roles
WHERE scenario_id = sqlc.arg(scenario_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: InsertCrewSuggestion :one
INSERT INTO public.crew_suggestions (
    id, tenant_id, owner_actor_id, origin, status, verdict, template_lens,
    recommended_template, focus_areas, matter_key, evidence_fingerprint, base_crew_version,
    model_used, payload_json, expires_at
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(origin)::text,
    sqlc.arg(status)::text,
    sqlc.arg(verdict)::text,
    sqlc.arg(template_lens)::text,
    sqlc.arg(recommended_template)::text,
    sqlc.arg(focus_areas)::text[],
    sqlc.arg(matter_key)::text,
    sqlc.arg(evidence_fingerprint)::text,
    sqlc.arg(base_crew_version)::bigint,
    sqlc.arg(model_used)::text,
    sqlc.arg(payload_json)::jsonb,
    sqlc.arg(expires_at)::timestamptz
)
RETURNING id, tenant_id, owner_actor_id, origin, status, verdict, template_lens,
          recommended_template, focus_areas, matter_key, evidence_fingerprint, base_crew_version,
          model_used, payload_json, snoozed_until, applied_revision_id,
          proactive_message_id, created_at, updated_at, expires_at;

-- name: GetCrewSuggestionByID :one
SELECT id, tenant_id, owner_actor_id, origin, status, verdict, template_lens,
       recommended_template, focus_areas, matter_key, evidence_fingerprint, base_crew_version,
       model_used, payload_json, snoozed_until, applied_revision_id,
       proactive_message_id, created_at, updated_at, expires_at
FROM public.crew_suggestions
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: ListCrewSuggestionsByOwner :many
SELECT id, tenant_id, owner_actor_id, origin, status, verdict, template_lens,
       recommended_template, focus_areas, matter_key, evidence_fingerprint, base_crew_version,
       model_used, payload_json, snoozed_until, applied_revision_id,
       proactive_message_id, created_at, updated_at, expires_at
FROM public.crew_suggestions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY created_at DESC, id DESC
LIMIT 20;

-- name: AllocateCrewDiagnosisToken :one
UPDATE public.crew_owner_states
SET updated_at = greatest(
    clock_timestamp(),
    updated_at + interval '1 microsecond',
    coalesce(last_proactive_checked_at + interval '1 microsecond', updated_at + interval '1 microsecond')
)
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
RETURNING tenant_id, owner_actor_id, state_version, proactive_enabled, snoozed_until,
          preferred_templates, declined_matter_keys, last_evaluated_evidence_fingerprint,
          last_proactive_checked_at, updated_at AS allocated_at,
          clock_timestamp()::timestamptz AS db_now,
          (extract(epoch FROM updated_at) * 1000000)::bigint AS token;

-- name: ListLegacyManualSuggestionIDs :many
SELECT id
FROM public.crew_suggestions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND origin <> 'proactive'
  AND base_crew_version = sqlc.arg(base_crew_version)::bigint
  AND NOT (payload_json ? 'diagnosis_owner_seq');

-- name: GetMaxCommittedManualDiagnosisSeq :one
SELECT coalesce(
    max(
        CASE
            WHEN (payload_json ->> 'diagnosis_owner_seq') ~ '^[0-9]+$'
            THEN (payload_json ->> 'diagnosis_owner_seq')::bigint
            ELSE 0
        END
    ),
    0
)::bigint AS max_seq
FROM public.crew_suggestions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND origin <> 'proactive'
  AND base_crew_version = sqlc.arg(base_crew_version)::bigint;

-- name: UpdateCrewSuggestionStatus :one
UPDATE public.crew_suggestions
SET status = sqlc.arg(status)::text,
    snoozed_until = sqlc.narg(snoozed_until)::timestamptz,
    applied_revision_id = coalesce(sqlc.narg(applied_revision_id)::text, applied_revision_id),
    proactive_message_id = coalesce(sqlc.narg(proactive_message_id)::text, proactive_message_id),
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
RETURNING id, tenant_id, owner_actor_id, origin, status, verdict, template_lens,
          recommended_template, focus_areas, matter_key, evidence_fingerprint, base_crew_version,
          model_used, payload_json, snoozed_until, applied_revision_id,
          proactive_message_id, created_at, updated_at, expires_at;

-- name: SupersedeOpenCrewSuggestions :exec
UPDATE public.crew_suggestions
SET status = 'superseded',
    updated_at = clock_timestamp()
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND status = 'proposed'
  AND id <> sqlc.arg(keep_id)::text;

-- name: ListCrewSuppressionsByOwner :many
SELECT tenant_id, owner_actor_id, matter_key, scope, evidence_fingerprint,
       reason, until_at, created_at, updated_at
FROM public.crew_suppressions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY updated_at DESC, matter_key ASC;

-- name: GetCrewSuppression :one
SELECT tenant_id, owner_actor_id, matter_key, scope, evidence_fingerprint,
       reason, until_at, created_at, updated_at
FROM public.crew_suppressions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND matter_key = sqlc.arg(matter_key)::text;

-- name: UpsertCrewSuppression :exec
INSERT INTO public.crew_suppressions (
    tenant_id, owner_actor_id, matter_key, scope, evidence_fingerprint, reason, until_at
)
VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(matter_key)::text,
    sqlc.arg(scope)::text,
    sqlc.arg(evidence_fingerprint)::text,
    sqlc.arg(reason)::text,
    sqlc.narg(until_at)::timestamptz
)
ON CONFLICT (tenant_id, owner_actor_id, matter_key) DO UPDATE
SET scope = EXCLUDED.scope,
    evidence_fingerprint = EXCLUDED.evidence_fingerprint,
    reason = EXCLUDED.reason,
    until_at = EXCLUDED.until_at,
    updated_at = clock_timestamp();

-- name: DeleteCrewSuppression :exec
DELETE FROM public.crew_suppressions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND matter_key = sqlc.arg(matter_key)::text;

-- name: InsertCrewRevision :one
INSERT INTO public.crew_revisions (
    id, tenant_id, owner_actor_id, suggestion_id, base_crew_version, applied_crew_version,
    template_kind, applied_operation_ids, scenario_keys, summary, warm_note,
    before_snapshot_json, after_snapshot_json, baseline_metrics_json
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.narg(suggestion_id)::text,
    sqlc.arg(base_crew_version)::bigint,
    sqlc.arg(applied_crew_version)::bigint,
    sqlc.arg(template_kind)::text,
    sqlc.arg(applied_operation_ids)::text[],
    sqlc.arg(scenario_keys)::text[],
    sqlc.arg(summary)::text,
    sqlc.arg(warm_note)::text,
    sqlc.arg(before_snapshot_json)::jsonb,
    sqlc.arg(after_snapshot_json)::jsonb,
    sqlc.arg(baseline_metrics_json)::jsonb
)
RETURNING id, tenant_id, owner_actor_id, suggestion_id, base_crew_version, applied_crew_version,
          template_kind, applied_operation_ids, scenario_keys, summary, warm_note,
          before_snapshot_json, after_snapshot_json, baseline_metrics_json,
          applied_at, undone_at, undone_crew_version;

-- name: GetCrewRevisionByID :one
SELECT id, tenant_id, owner_actor_id, suggestion_id, base_crew_version, applied_crew_version,
       template_kind, applied_operation_ids, scenario_keys, summary, warm_note,
       before_snapshot_json, after_snapshot_json, baseline_metrics_json,
       applied_at, undone_at, undone_crew_version
FROM public.crew_revisions
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: ListCrewRevisionsByOwner :many
SELECT id, tenant_id, owner_actor_id, suggestion_id, base_crew_version, applied_crew_version,
       template_kind, applied_operation_ids, scenario_keys, summary, warm_note,
       before_snapshot_json, after_snapshot_json, baseline_metrics_json,
       applied_at, undone_at, undone_crew_version
FROM public.crew_revisions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY applied_at DESC, id DESC
LIMIT 20;

-- name: MarkCrewRevisionUndone :one
UPDATE public.crew_revisions
SET undone_at = clock_timestamp(),
    undone_crew_version = sqlc.arg(undone_crew_version)::bigint
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND undone_at IS NULL
RETURNING id, tenant_id, owner_actor_id, suggestion_id, base_crew_version, applied_crew_version,
          template_kind, applied_operation_ids, scenario_keys, summary, warm_note,
          before_snapshot_json, after_snapshot_json, baseline_metrics_json,
          applied_at, undone_at, undone_crew_version;

-- name: InsertCrewFeedback :one
INSERT INTO public.crew_feedback (id, tenant_id, owner_actor_id, revision_id, outcome, note)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(revision_id)::text,
    sqlc.arg(outcome)::text,
    sqlc.arg(note)::text
)
RETURNING id, tenant_id, owner_actor_id, revision_id, outcome, note, created_at;

-- name: ListCrewFeedbackByRevision :many
SELECT id, tenant_id, owner_actor_id, revision_id, outcome, note, created_at
FROM public.crew_feedback
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND revision_id = sqlc.arg(revision_id)::text
ORDER BY created_at DESC, id DESC
LIMIT 20;

-- name: ListRecentCrewFeedbackByOwner :many
SELECT cf.id, cf.tenant_id, cf.owner_actor_id, cf.revision_id, cf.outcome, cf.note, cf.created_at,
       cr.template_kind, cr.scenario_keys, cr.summary AS revision_summary
FROM public.crew_feedback cf
JOIN public.crew_revisions cr
  ON cr.id = cf.revision_id
 AND cr.tenant_id = cf.tenant_id
WHERE cf.tenant_id = sqlc.arg(tenant_id)::text
  AND cf.owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY cf.created_at DESC, cf.id DESC
LIMIT 20;

-- name: InsertCrewTaskObservation :one
INSERT INTO public.crew_task_observations (
    id, tenant_id, owner_actor_id, scenario_id, scenario_key, crew_revision_id,
    crew_state_version, work_item_id, room_id, message_id, dispatched_actor_id,
    handoff_mode, role_plan_json, status
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.narg(scenario_id)::text,
    sqlc.arg(scenario_key)::text,
    sqlc.narg(crew_revision_id)::text,
    sqlc.arg(crew_state_version)::bigint,
    sqlc.narg(work_item_id)::text,
    sqlc.narg(room_id)::text,
    sqlc.narg(message_id)::text,
    sqlc.arg(dispatched_actor_id)::text,
    sqlc.arg(handoff_mode)::text,
    sqlc.arg(role_plan_json)::jsonb,
    'running'
)
RETURNING id, tenant_id, owner_actor_id, scenario_id, scenario_key, crew_revision_id,
          crew_state_version, work_item_id, room_id, message_id, dispatched_actor_id,
          handoff_mode, role_plan_json, status, manual_handoff_needed, reassigned,
          repeat_reminder_count, created_at, updated_at;

-- name: GetCrewTaskObservationByID :one
SELECT id, tenant_id, owner_actor_id, scenario_id, scenario_key, crew_revision_id,
       crew_state_version, work_item_id, room_id, message_id, dispatched_actor_id,
       handoff_mode, role_plan_json, status, manual_handoff_needed, reassigned,
       repeat_reminder_count, created_at, updated_at
FROM public.crew_task_observations
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: UpdateCrewTaskObservationOutcome :one
UPDATE public.crew_task_observations
SET status = sqlc.arg(status)::text,
    manual_handoff_needed = sqlc.arg(manual_handoff_needed)::boolean,
    reassigned = sqlc.arg(reassigned)::boolean,
    repeat_reminder_count = sqlc.arg(repeat_reminder_count)::integer,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
RETURNING id, tenant_id, owner_actor_id, scenario_id, scenario_key, crew_revision_id,
          crew_state_version, work_item_id, room_id, message_id, dispatched_actor_id,
          handoff_mode, role_plan_json, status, manual_handoff_needed, reassigned,
          repeat_reminder_count, created_at, updated_at;

-- name: ListCrewTaskObservationsByOwnerSince :many
SELECT id, tenant_id, owner_actor_id, scenario_id, scenario_key, crew_revision_id,
       crew_state_version, work_item_id, room_id, message_id, dispatched_actor_id,
       handoff_mode, role_plan_json, status, manual_handoff_needed, reassigned,
       repeat_reminder_count, created_at, updated_at
FROM public.crew_task_observations
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND created_at >= sqlc.arg(since)::timestamptz
ORDER BY created_at DESC, id DESC
LIMIT 120;

-- name: GetNextCrewRevisionAppliedAtForScenarios :one
SELECT min(applied_at)::timestamptz AS next_applied_at
FROM public.crew_revisions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND id <> sqlc.arg(revision_id)::text
  AND applied_at > sqlc.arg(since)::timestamptz
  AND scenario_keys && sqlc.arg(scenario_keys)::text[];

-- name: ListCrewTaskObservationsByRevision :many
SELECT id, tenant_id, owner_actor_id, scenario_id, scenario_key, crew_revision_id,
       crew_state_version, work_item_id, room_id, message_id, dispatched_actor_id,
       handoff_mode, role_plan_json, status, manual_handoff_needed, reassigned,
       repeat_reminder_count, created_at, updated_at
FROM public.crew_task_observations
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND (
      crew_revision_id = sqlc.arg(revision_id)::text
      OR (
          crew_revision_id IS NULL
          AND cardinality(sqlc.arg(scenario_keys)::text[]) > 0
          AND scenario_key = ANY(sqlc.arg(scenario_keys)::text[])
          AND created_at >= sqlc.arg(since)::timestamptz
          AND (
              sqlc.narg(until)::timestamptz IS NULL
              OR created_at < sqlc.narg(until)::timestamptz
          )
      )
  )
ORDER BY created_at DESC, id DESC
LIMIT 120;
