-- name: LockPersonalPulseOwner :exec
SELECT pg_advisory_xact_lock(
    hashtextextended('personal_pulse:' || sqlc.arg(tenant_id)::text || ':' || sqlc.arg(owner_actor_id)::text, 0)
);

-- name: ListPersonalIdeasByOwner :many
SELECT
    id,
    tenant_id,
    owner_actor_id,
    source_key,
    origin_kind,
    status,
    title,
    summary,
    why_now,
    suggested_first_step,
    evidence_json,
    tags_json,
    confidence,
    promoted_goal_id,
    last_run_room_id,
    created_at,
    updated_at,
    locale,
    suggestion_category,
    run_prompt,
    topic_signature
FROM public.personal_ideas
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY
    CASE status
        WHEN 'fresh' THEN 0
        WHEN 'incubating' THEN 1
        WHEN 'promoted' THEN 2
        ELSE 3
    END,
    confidence DESC,
    updated_at DESC,
    id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: GetPersonalIdeaByIDForOwner :one
SELECT
    id,
    tenant_id,
    owner_actor_id,
    source_key,
    origin_kind,
    status,
    title,
    summary,
    why_now,
    suggested_first_step,
    evidence_json,
    tags_json,
    confidence,
    promoted_goal_id,
    last_run_room_id,
    created_at,
    updated_at,
    locale,
    suggestion_category,
    run_prompt,
    topic_signature
FROM public.personal_ideas
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: GetPersonalIdeaBySourceKeyForOwner :one
SELECT
    id,
    tenant_id,
    owner_actor_id,
    source_key,
    origin_kind,
    status,
    title,
    summary,
    why_now,
    suggested_first_step,
    evidence_json,
    tags_json,
    confidence,
    promoted_goal_id,
    last_run_room_id,
    created_at,
    updated_at,
    locale,
    suggestion_category,
    run_prompt,
    topic_signature
FROM public.personal_ideas
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND source_key = sqlc.arg(source_key)::text;

-- name: InsertPersonalIdea :one
INSERT INTO public.personal_ideas (
    id,
    tenant_id,
    owner_actor_id,
    source_key,
    origin_kind,
    status,
    title,
    summary,
    why_now,
    suggested_first_step,
    evidence_json,
    tags_json,
    confidence,
    locale,
    suggestion_category,
    run_prompt,
    topic_signature
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(source_key)::text,
    sqlc.arg(origin_kind)::text,
    sqlc.arg(status)::text,
    sqlc.arg(title)::text,
    sqlc.arg(summary)::text,
    sqlc.arg(why_now)::text,
    sqlc.arg(suggested_first_step)::text,
    sqlc.arg(evidence_json)::jsonb,
    sqlc.arg(tags_json)::jsonb,
    sqlc.arg(confidence)::integer,
    sqlc.arg(locale)::text,
    sqlc.arg(suggestion_category)::text,
    sqlc.arg(run_prompt)::text,
    sqlc.arg(topic_signature)::text
)
RETURNING
    id,
    tenant_id,
    owner_actor_id,
    source_key,
    origin_kind,
    status,
    title,
    summary,
    why_now,
    suggested_first_step,
    evidence_json,
    tags_json,
    confidence,
    promoted_goal_id,
    last_run_room_id,
    created_at,
    updated_at,
    locale,
    suggestion_category,
    run_prompt,
    topic_signature;

-- name: UpdatePersonalIdeaByIDForOwner :one
UPDATE public.personal_ideas
SET status = sqlc.arg(status)::text,
    title = sqlc.arg(title)::text,
    summary = sqlc.arg(summary)::text,
    why_now = sqlc.arg(why_now)::text,
    suggested_first_step = sqlc.arg(suggested_first_step)::text,
    tags_json = sqlc.arg(tags_json)::jsonb,
    promoted_goal_id = sqlc.narg(promoted_goal_id)::text,
    last_run_room_id = sqlc.arg(last_run_room_id)::text,
    suggestion_category = sqlc.arg(suggestion_category)::text,
    run_prompt = sqlc.arg(run_prompt)::text,
    topic_signature = sqlc.arg(topic_signature)::text,
    updated_at = sqlc.arg(now_at)::timestamptz
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
RETURNING
    id,
    tenant_id,
    owner_actor_id,
    source_key,
    origin_kind,
    status,
    title,
    summary,
    why_now,
    suggested_first_step,
    evidence_json,
    tags_json,
    confidence,
    promoted_goal_id,
    last_run_room_id,
    created_at,
    updated_at,
    locale,
    suggestion_category,
    run_prompt,
    topic_signature;

-- name: UpdateDistilledPersonalIdeaByIDForOwner :one
UPDATE public.personal_ideas
SET origin_kind = sqlc.arg(origin_kind)::text,
    title = sqlc.arg(title)::text,
    summary = sqlc.arg(summary)::text,
    why_now = sqlc.arg(why_now)::text,
    suggested_first_step = sqlc.arg(suggested_first_step)::text,
    evidence_json = sqlc.arg(evidence_json)::jsonb,
    tags_json = sqlc.arg(tags_json)::jsonb,
    confidence = sqlc.arg(confidence)::integer,
    locale = sqlc.arg(locale)::text,
    suggestion_category = sqlc.arg(suggestion_category)::text,
    run_prompt = sqlc.arg(run_prompt)::text,
    topic_signature = sqlc.arg(topic_signature)::text,
    updated_at = sqlc.arg(now_at)::timestamptz
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND status = 'fresh'
  AND source_key <> ''
RETURNING
    id,
    tenant_id,
    owner_actor_id,
    source_key,
    origin_kind,
    status,
    title,
    summary,
    why_now,
    suggested_first_step,
    evidence_json,
    tags_json,
    confidence,
    promoted_goal_id,
    last_run_room_id,
    created_at,
    updated_at,
    locale,
    suggestion_category,
    run_prompt,
    topic_signature;

-- name: DeletePersonalIdeaByIDForOwner :execrows
DELETE FROM public.personal_ideas
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: ListPersonalGoalsByOwner :many
SELECT
    id,
    tenant_id,
    owner_actor_id,
    source_idea_id,
    title,
    outcome,
    status,
    health,
    cadence,
    target_date,
    contract_locked,
    contract_revision,
    contract_locked_at,
    checkpoints_json,
    boundaries_json,
    linked_work_item_ids_json,
    last_checkin_at,
    created_at,
    updated_at
FROM public.personal_goals
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY
    CASE status
        WHEN 'active' THEN 0
        WHEN 'paused' THEN 1
        WHEN 'achieved' THEN 2
        ELSE 3
    END,
    updated_at DESC,
    id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: GetPersonalGoalByIDForOwner :one
SELECT
    id,
    tenant_id,
    owner_actor_id,
    source_idea_id,
    title,
    outcome,
    status,
    health,
    cadence,
    target_date,
    contract_locked,
    contract_revision,
    contract_locked_at,
    checkpoints_json,
    boundaries_json,
    linked_work_item_ids_json,
    last_checkin_at,
    created_at,
    updated_at
FROM public.personal_goals
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: InsertPersonalGoal :one
INSERT INTO public.personal_goals (
    id,
    tenant_id,
    owner_actor_id,
    source_idea_id,
    title,
    outcome,
    status,
    health,
    cadence,
    target_date,
    contract_locked,
    contract_revision,
    contract_locked_at,
    checkpoints_json,
    boundaries_json,
    linked_work_item_ids_json,
    last_checkin_at
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.narg(source_idea_id)::text,
    sqlc.arg(title)::text,
    sqlc.arg(outcome)::text,
    sqlc.arg(status)::text,
    sqlc.arg(health)::text,
    sqlc.arg(cadence)::text,
    sqlc.narg(target_date)::date,
    sqlc.arg(contract_locked)::boolean,
    sqlc.arg(contract_revision)::integer,
    sqlc.narg(contract_locked_at)::timestamptz,
    sqlc.arg(checkpoints_json)::jsonb,
    sqlc.arg(boundaries_json)::jsonb,
    sqlc.arg(linked_work_item_ids_json)::jsonb,
    sqlc.narg(last_checkin_at)::timestamptz
)
RETURNING
    id,
    tenant_id,
    owner_actor_id,
    source_idea_id,
    title,
    outcome,
    status,
    health,
    cadence,
    target_date,
    contract_locked,
    contract_revision,
    contract_locked_at,
    checkpoints_json,
    boundaries_json,
    linked_work_item_ids_json,
    last_checkin_at,
    created_at,
    updated_at;

-- name: UpdatePersonalGoalByIDForOwner :one
UPDATE public.personal_goals
SET title = sqlc.arg(title)::text,
    outcome = sqlc.arg(outcome)::text,
    status = sqlc.arg(status)::text,
    health = sqlc.arg(health)::text,
    cadence = sqlc.arg(cadence)::text,
    target_date = sqlc.narg(target_date)::date,
    contract_locked = sqlc.arg(contract_locked)::boolean,
    contract_revision = sqlc.arg(contract_revision)::integer,
    contract_locked_at = sqlc.narg(contract_locked_at)::timestamptz,
    checkpoints_json = sqlc.arg(checkpoints_json)::jsonb,
    boundaries_json = sqlc.arg(boundaries_json)::jsonb,
    linked_work_item_ids_json = sqlc.arg(linked_work_item_ids_json)::jsonb,
    last_checkin_at = sqlc.narg(last_checkin_at)::timestamptz,
    updated_at = sqlc.arg(now_at)::timestamptz
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
RETURNING
    id,
    tenant_id,
    owner_actor_id,
    source_idea_id,
    title,
    outcome,
    status,
    health,
    cadence,
    target_date,
    contract_locked,
    contract_revision,
    contract_locked_at,
    checkpoints_json,
    boundaries_json,
    linked_work_item_ids_json,
    last_checkin_at,
    created_at,
    updated_at;

-- name: DeletePersonalGoalByIDForOwner :execrows
DELETE FROM public.personal_goals
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: ListPersonalMomentFeedbackByOwner :many
SELECT
    moment_key,
    action,
    note,
    applied_rule_id,
    snoozed_until,
    muted,
    created_at,
    updated_at
FROM public.personal_moment_feedback
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY updated_at DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: GetPersonalMomentFeedbackByKey :one
SELECT
    moment_key,
    action,
    note,
    applied_rule_id,
    snoozed_until,
    muted,
    created_at,
    updated_at
FROM public.personal_moment_feedback
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND moment_key = sqlc.arg(moment_key)::text;

-- name: UpsertPersonalMomentFeedback :one
INSERT INTO public.personal_moment_feedback (
    tenant_id,
    owner_actor_id,
    moment_key,
    action,
    note,
    applied_rule_id,
    snoozed_until,
    muted,
    updated_at
)
VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(moment_key)::text,
    sqlc.arg(action)::text,
    sqlc.arg(note)::text,
    sqlc.arg(applied_rule_id)::text,
    sqlc.narg(snoozed_until)::timestamptz,
    sqlc.arg(muted)::boolean,
    sqlc.arg(now_at)::timestamptz
)
ON CONFLICT (tenant_id, owner_actor_id, moment_key) DO UPDATE
SET action = excluded.action,
    note = excluded.note,
    applied_rule_id = CASE
        WHEN sqlc.arg(clear_applied_rule)::boolean THEN ''
        WHEN excluded.applied_rule_id <> '' THEN excluded.applied_rule_id
        ELSE personal_moment_feedback.applied_rule_id
    END,
    snoozed_until = excluded.snoozed_until,
    muted = excluded.muted,
    updated_at = excluded.updated_at
RETURNING
    moment_key,
    action,
    note,
    applied_rule_id,
    snoozed_until,
    muted,
    created_at,
    updated_at;

-- name: GetPersonalPulseState :one
SELECT
    tenant_id,
    owner_actor_id,
    last_moments_seen_at,
    last_distilled_at,
    updated_at,
    last_distilled_locale,
    last_moments_locale,
    moments_synthesis_json,
    synthesis_requested_at
FROM public.personal_pulse_state
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: UpsertPersonalPulseMomentsSeen :one
INSERT INTO public.personal_pulse_state (
    tenant_id,
    owner_actor_id,
    last_moments_seen_at,
    updated_at
)
VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(seen_at)::timestamptz,
    sqlc.arg(seen_at)::timestamptz
)
ON CONFLICT (tenant_id, owner_actor_id) DO UPDATE
SET last_moments_seen_at = excluded.last_moments_seen_at,
    updated_at = excluded.updated_at
RETURNING
    tenant_id,
    owner_actor_id,
    last_moments_seen_at,
    last_distilled_at,
    updated_at,
    last_distilled_locale,
    last_moments_locale,
    moments_synthesis_json,
    synthesis_requested_at;

-- name: SetPersonalPulseSynthesisRequested :exec
INSERT INTO public.personal_pulse_state (
    tenant_id,
    owner_actor_id,
    synthesis_requested_at,
    updated_at
)
VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.narg(requested_at)::timestamptz,
    sqlc.arg(now_at)::timestamptz
)
ON CONFLICT (tenant_id, owner_actor_id) DO UPDATE
SET synthesis_requested_at = excluded.synthesis_requested_at,
    updated_at = excluded.updated_at;

-- name: UpsertPersonalPulseLastDistilled :exec
INSERT INTO public.personal_pulse_state (
    tenant_id,
    owner_actor_id,
    last_distilled_at,
    last_distilled_locale,
    updated_at
)
VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(distilled_at)::timestamptz,
    sqlc.arg(locale)::text,
    sqlc.arg(distilled_at)::timestamptz
)
ON CONFLICT (tenant_id, owner_actor_id) DO UPDATE
SET last_distilled_at = excluded.last_distilled_at,
    last_distilled_locale = excluded.last_distilled_locale,
    updated_at = excluded.updated_at;

-- name: UpsertPersonalPulseMomentsSynthesis :exec
INSERT INTO public.personal_pulse_state (
    tenant_id,
    owner_actor_id,
    last_moments_locale,
    moments_synthesis_json,
    updated_at
)
VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(locale)::text,
    sqlc.arg(moments_synthesis_json)::jsonb,
    sqlc.arg(now_at)::timestamptz
)
ON CONFLICT (tenant_id, owner_actor_id) DO UPDATE
SET last_moments_locale = excluded.last_moments_locale,
    moments_synthesis_json = excluded.moments_synthesis_json,
    updated_at = excluded.updated_at;

-- name: ListRecentOwnerWorkItemsForPulse :many
SELECT
    wi.id,
    wi.number,
    wi.kind,
    wi.title,
    wi.description,
    wi.state,
    wi.resolution,
    wi.priority,
    wi.task_execution_status,
    wi.wait_reason,
    wi.wake_source,
    wi.goal_id,
    wi.created_at,
    wi.updated_at
FROM public.work_items wi
WHERE wi.tenant_id = sqlc.arg(tenant_id)::text
  AND wi.archived_at IS NULL
  AND (
      wi.created_by_actor_id = sqlc.arg(owner_actor_id)::text
      OR EXISTS (
          SELECT 1 FROM public.work_item_assignments direct_assignment
          WHERE direct_assignment.work_item_id = wi.id
            AND direct_assignment.actor_id = sqlc.arg(owner_actor_id)::text
      )
      OR EXISTS (
          SELECT 1 FROM public.message_cards card
          WHERE card.work_item_id = wi.id
            AND card.decision_owner_actor_id = sqlc.arg(owner_actor_id)::text
      )
      OR EXISTS (
          SELECT 1
          FROM public.work_item_assignments sponsored_assignment
          JOIN public.agent_registrations registration
            ON registration.actor_id = sponsored_assignment.actor_id
           AND registration.tenant_id = wi.tenant_id
          WHERE sponsored_assignment.work_item_id = wi.id
            AND COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = sqlc.arg(owner_actor_id)::text
      )
  )
ORDER BY wi.updated_at DESC, wi.id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: ListPulseWorkItemsByGoalOrIDs :many
SELECT
    wi.id,
    wi.number,
    wi.kind,
    wi.title,
    wi.state,
    wi.resolution,
    wi.priority,
    wi.task_execution_status,
    wi.goal_id,
    wi.archived_at,
    wi.updated_at
FROM public.work_items wi
WHERE wi.tenant_id = sqlc.arg(tenant_id)::text
  AND (
      wi.goal_id = ANY(sqlc.arg(goal_ids)::text[])
      OR wi.id = ANY(sqlc.arg(work_item_ids)::text[])
  )
ORDER BY wi.updated_at DESC, wi.id DESC;

-- name: SetWorkItemGoalIDForTenant :execrows
UPDATE public.work_items
SET goal_id = sqlc.narg(goal_id)::text,
    updated_at = now()
WHERE id = sqlc.arg(work_item_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: ClearWorkItemGoalIDForGoal :exec
UPDATE public.work_items
SET goal_id = NULL,
    updated_at = now()
WHERE id = sqlc.arg(work_item_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND goal_id = sqlc.arg(goal_id)::text;

-- name: ListPersonalGoalTitlesByIDs :many
SELECT id, owner_actor_id, title
FROM public.personal_goals
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND id = ANY(sqlc.arg(goal_ids)::text[]);

-- name: GetPersonalGoalForTenantOwner :one
SELECT id, title
FROM public.personal_goals
WHERE id = sqlc.arg(goal_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;
