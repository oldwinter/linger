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
    updated_at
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
    updated_at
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
    updated_at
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
    confidence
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
    sqlc.arg(confidence)::integer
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
    updated_at;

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
    updated_at;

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
    created_at,
    updated_at
FROM public.personal_moment_feedback
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY updated_at DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: UpsertPersonalMomentFeedback :one
INSERT INTO public.personal_moment_feedback (
    tenant_id,
    owner_actor_id,
    moment_key,
    action,
    note,
    applied_rule_id,
    updated_at
)
VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(moment_key)::text,
    sqlc.arg(action)::text,
    sqlc.arg(note)::text,
    sqlc.arg(applied_rule_id)::text,
    sqlc.arg(now_at)::timestamptz
)
ON CONFLICT (tenant_id, owner_actor_id, moment_key) DO UPDATE
SET action = excluded.action,
    note = excluded.note,
    applied_rule_id = CASE
        WHEN excluded.applied_rule_id <> '' THEN excluded.applied_rule_id
        ELSE personal_moment_feedback.applied_rule_id
    END,
    updated_at = excluded.updated_at
RETURNING
    moment_key,
    action,
    note,
    applied_rule_id,
    created_at,
    updated_at;

-- name: ListRecentOwnerWorkItemsForPulse :many
SELECT
    id,
    title,
    description,
    state,
    resolution,
    priority,
    created_at,
    updated_at
FROM public.work_items
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND created_by_actor_id = sqlc.arg(owner_actor_id)::text
  AND archived_at IS NULL
ORDER BY updated_at DESC, id DESC
LIMIT sqlc.arg(limit_rows)::integer;
