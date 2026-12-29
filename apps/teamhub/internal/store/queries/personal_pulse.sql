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

-- name: ListPulseFinalizedMeetingsWithNotesInRange :many
SELECT
    capture.id,
    capture.room_id,
    capture.created_at,
    coalesce(
        CASE
            WHEN capture.quick_notes_state = 'ready' THEN NULLIF(btrim(capture.quick_notes ->> 'title'), '')
            ELSE NULL
        END,
        ''
    )::text AS title,
    coalesce(capture.quick_notes_state, '')::text AS quick_notes_state,
    capture.quick_notes
FROM public.capture_sessions capture
JOIN public.rooms room
  ON room.id = capture.room_id
 AND room.tenant_id = capture.tenant_id
 AND room.deleted_at IS NULL
JOIN public.room_members membership
  ON membership.tenant_id = capture.tenant_id
 AND membership.room_id = public.collaboration_membership_room_id(capture.room_id)
 AND membership.actor_id = sqlc.arg(owner_actor_id)::text
WHERE capture.tenant_id = sqlc.arg(tenant_id)::text
  AND capture.status = 'finalized'
  AND capture.hidden_at IS NULL
  AND NOT EXISTS (
      SELECT 1
      FROM public.hidden_meetings hidden
      WHERE hidden.tenant_id = capture.tenant_id
        AND hidden.owner_actor_id = sqlc.arg(owner_actor_id)::text
        AND hidden.capture_session_id = capture.id
  )
  AND capture.created_at >= sqlc.arg(start_at)::timestamptz
  AND capture.created_at < sqlc.arg(end_at)::timestamptz
ORDER BY capture.created_at DESC, capture.id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: ListActivePersonalGoalsForHealthSweep :many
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
WHERE status = 'active'
ORDER BY updated_at ASC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: UpdatePersonalGoalHealthOnly :exec
UPDATE public.personal_goals
SET health = sqlc.arg(health)::text
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND status = 'active'
  AND health <> sqlc.arg(health)::text;

-- name: ListRecentHumanConversationMessagesForPulse :many
SELECT
    msg.id,
    msg.room_id,
    coalesce(room.name, '')::text AS room_name,
    msg.author_actor_id,
    msg.body,
    msg.created_at
FROM public.messages msg
JOIN public.rooms room
  ON room.id = msg.room_id
 AND room.tenant_id = msg.tenant_id
 AND room.deleted_at IS NULL
 AND room.archived_at IS NULL
 AND NOT room.memory_excluded
JOIN public.room_members membership
  ON membership.tenant_id = msg.tenant_id
 AND membership.room_id = public.collaboration_membership_room_id(msg.room_id)
 AND membership.actor_id = sqlc.arg(owner_actor_id)::text
WHERE msg.tenant_id = sqlc.arg(tenant_id)::text
  AND msg.author_actor_id = sqlc.arg(owner_actor_id)::text
  AND msg.message_kind = 'conversation'
  AND msg.card_context_message_id IS NULL
  AND char_length(btrim(msg.body)) >= 6
  AND NOT EXISTS (
    SELECT 1 FROM agent_runtime_inputs withdrawn
    WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=msg.id
      AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
      AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
  )
  AND msg.created_at >= sqlc.arg(start_at)::timestamptz
  AND msg.created_at < sqlc.arg(end_at)::timestamptz
ORDER BY msg.created_at DESC, msg.id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: ListRecentOwnerRoutineRunsForPulse :many
SELECT
    run.id,
    run.routine_id,
    run.room_id,
    reminder.name AS routine_name,
    run.status,
    run.summary,
    run.error_message,
    coalesce(run.finished_at, run.started_at)::timestamptz AS event_at
FROM public.routine_runs run
JOIN public.room_reminders reminder
  ON reminder.id = run.routine_id
 AND reminder.tenant_id = run.tenant_id
JOIN public.rooms room
  ON room.id = run.room_id
 AND room.tenant_id = run.tenant_id
 AND room.deleted_at IS NULL
JOIN public.room_members membership
  ON membership.tenant_id = run.tenant_id
 AND membership.room_id = public.collaboration_membership_room_id(run.room_id)
 AND membership.actor_id = sqlc.arg(owner_actor_id)::text
WHERE run.tenant_id = sqlc.arg(tenant_id)::text
  AND run.status IN ('succeeded', 'failed')
  AND (run.status = 'failed' OR char_length(btrim(run.summary)) >= 10)
  AND coalesce(run.finished_at, run.started_at) >= sqlc.arg(start_at)::timestamptz
  AND coalesce(run.finished_at, run.started_at) < sqlc.arg(end_at)::timestamptz
ORDER BY coalesce(run.finished_at, run.started_at) DESC, run.id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: ListPendingOwnerWikiProposalsForPulse :many
SELECT
    id,
    page_key,
    kind,
    title,
    target_section,
    content,
    created_at,
    updated_at
FROM public.wiki_proposals
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND status = 'pending'
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: ListRecentOwnerDocumentsForPulse :many
SELECT
    doc.id,
    doc.title,
    coalesce(nullif(body.markdown, ''), body.search_text)::text AS content,
    doc.updated_at
FROM public.documents doc
JOIN public.document_texts body
  ON body.document_id = doc.id
 AND body.source_id = doc.current_version_id
 AND body.status = 'ready'
 AND (body.markdown <> '' OR body.search_text <> '')
WHERE doc.tenant_id = sqlc.arg(tenant_id)::text
  AND doc.owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND doc.status = 'active'
  AND NOT EXISTS (
      SELECT 1
      FROM public.document_wiki_pages wp
      WHERE wp.document_id = doc.id
        AND wp.tenant_id = doc.tenant_id
  )
  AND doc.updated_at >= sqlc.arg(start_at)::timestamptz
  AND doc.updated_at < sqlc.arg(end_at)::timestamptz
ORDER BY doc.updated_at DESC, doc.id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- --- Personal Pulse v2 Engine Queries ---

-- name: GetPersonalPulseEdition :one
SELECT
    tenant_id,
    owner_actor_id,
    edition_day,
    locale,
    edition_slot,
    headline,
    summary_narration,
    highlights_json,
    cards_json,
    overflow_cards_json,
    idea_suggestions_json,
    goal_recommendations_json,
    active_goal_nudges_json,
    generation_source,
    model_name,
    input_fingerprint,
    generated_at,
    updated_at
FROM public.personal_pulse_editions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND edition_day = sqlc.arg(edition_day)::date
  AND locale = sqlc.arg(locale)::text;

-- name: GetLatestPersonalPulseEditionForOwner :one
SELECT
    tenant_id,
    owner_actor_id,
    edition_day,
    locale,
    edition_slot,
    headline,
    summary_narration,
    highlights_json,
    cards_json,
    overflow_cards_json,
    idea_suggestions_json,
    goal_recommendations_json,
    active_goal_nudges_json,
    generation_source,
    model_name,
    input_fingerprint,
    generated_at,
    updated_at
FROM public.personal_pulse_editions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY generated_at DESC, edition_day DESC
LIMIT 1;

-- name: UpsertPersonalPulseEdition :one
INSERT INTO public.personal_pulse_editions (
    tenant_id,
    owner_actor_id,
    edition_day,
    locale,
    edition_slot,
    headline,
    summary_narration,
    highlights_json,
    cards_json,
    overflow_cards_json,
    idea_suggestions_json,
    goal_recommendations_json,
    active_goal_nudges_json,
    generation_source,
    model_name,
    input_fingerprint,
    generated_at,
    updated_at
)
VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(edition_day)::date,
    sqlc.arg(locale)::text,
    sqlc.arg(edition_slot)::text,
    sqlc.arg(headline)::text,
    sqlc.arg(summary_narration)::text,
    sqlc.arg(highlights_json)::jsonb,
    sqlc.arg(cards_json)::jsonb,
    sqlc.arg(overflow_cards_json)::jsonb,
    sqlc.arg(idea_suggestions_json)::jsonb,
    sqlc.arg(goal_recommendations_json)::jsonb,
    sqlc.arg(active_goal_nudges_json)::jsonb,
    sqlc.arg(generation_source)::text,
    sqlc.arg(model_name)::text,
    sqlc.arg(input_fingerprint)::text,
    sqlc.arg(generated_at)::timestamptz,
    sqlc.arg(now_at)::timestamptz
)
ON CONFLICT (tenant_id, owner_actor_id, edition_day, locale) DO UPDATE
SET edition_slot = excluded.edition_slot,
    headline = excluded.headline,
    summary_narration = excluded.summary_narration,
    highlights_json = excluded.highlights_json,
    cards_json = excluded.cards_json,
    overflow_cards_json = excluded.overflow_cards_json,
    idea_suggestions_json = excluded.idea_suggestions_json,
    goal_recommendations_json = excluded.goal_recommendations_json,
    active_goal_nudges_json = excluded.active_goal_nudges_json,
    generation_source = excluded.generation_source,
    model_name = excluded.model_name,
    input_fingerprint = excluded.input_fingerprint,
    generated_at = excluded.generated_at,
    updated_at = excluded.updated_at
RETURNING
    tenant_id,
    owner_actor_id,
    edition_day,
    locale,
    edition_slot,
    headline,
    summary_narration,
    highlights_json,
    cards_json,
    overflow_cards_json,
    idea_suggestions_json,
    goal_recommendations_json,
    active_goal_nudges_json,
    generation_source,
    model_name,
    input_fingerprint,
    generated_at,
    updated_at;

-- name: GetPersonalPulseCuration :one
SELECT
    tenant_id,
    owner_actor_id,
    focus_prompt,
    muted_topics,
    auto_nightly_enabled,
    local_morning_hour,
    timezone,
    updated_at
FROM public.personal_pulse_curation
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text;

-- name: UpsertPersonalPulseCuration :one
INSERT INTO public.personal_pulse_curation (
    tenant_id,
    owner_actor_id,
    focus_prompt,
    muted_topics,
    auto_nightly_enabled,
    local_morning_hour,
    timezone,
    updated_at
)
VALUES (
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(focus_prompt)::text,
    sqlc.arg(muted_topics)::jsonb,
    sqlc.arg(auto_nightly_enabled)::boolean,
    sqlc.arg(local_morning_hour)::smallint,
    sqlc.arg(timezone)::text,
    sqlc.arg(now_at)::timestamptz
)
ON CONFLICT (tenant_id, owner_actor_id) DO UPDATE
SET focus_prompt = excluded.focus_prompt,
    muted_topics = excluded.muted_topics,
    auto_nightly_enabled = excluded.auto_nightly_enabled,
    local_morning_hour = excluded.local_morning_hour,
    timezone = excluded.timezone,
    updated_at = excluded.updated_at
RETURNING
    tenant_id,
    owner_actor_id,
    focus_prompt,
    muted_topics,
    auto_nightly_enabled,
    local_morning_hour,
    timezone,
    updated_at;

-- name: ListPersonalPulseSuppressionsByOwner :many
SELECT
    id,
    tenant_id,
    owner_actor_id,
    topic_key,
    entity_anchors,
    reason,
    exposure_count,
    suppressed_until,
    created_at,
    updated_at
FROM public.personal_pulse_suppressions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
ORDER BY updated_at DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: ListActivePersonalPulseSuppressions :many
SELECT
    id,
    tenant_id,
    owner_actor_id,
    topic_key,
    entity_anchors,
    reason,
    exposure_count,
    suppressed_until,
    created_at,
    updated_at
FROM public.personal_pulse_suppressions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND suppressed_until > sqlc.arg(now_at)::timestamptz
ORDER BY suppressed_until DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: UpsertPersonalPulseSuppression :one
INSERT INTO public.personal_pulse_suppressions (
    id,
    tenant_id,
    owner_actor_id,
    topic_key,
    entity_anchors,
    reason,
    exposure_count,
    suppressed_until,
    created_at,
    updated_at
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(topic_key)::text,
    sqlc.arg(entity_anchors)::jsonb,
    sqlc.arg(reason)::text,
    sqlc.arg(exposure_count)::integer,
    sqlc.arg(suppressed_until)::timestamptz,
    sqlc.arg(now_at)::timestamptz,
    sqlc.arg(now_at)::timestamptz
)
ON CONFLICT (tenant_id, owner_actor_id, topic_key) DO UPDATE
SET entity_anchors = CASE
        WHEN excluded.reason = 'curation_mute'
             AND personal_pulse_suppressions.reason IN ('dismissed', 'exposure_fatigue', 'muted', 'not_interested')
        THEN personal_pulse_suppressions.entity_anchors
        ELSE excluded.entity_anchors
    END,
    reason = CASE
        WHEN excluded.reason = 'curation_mute'
             AND personal_pulse_suppressions.reason IN ('dismissed', 'exposure_fatigue', 'muted', 'not_interested')
        THEN personal_pulse_suppressions.reason
        ELSE excluded.reason
    END,
    exposure_count = GREATEST(personal_pulse_suppressions.exposure_count, excluded.exposure_count),
    suppressed_until = CASE
        WHEN excluded.reason = 'curation_mute'
             AND personal_pulse_suppressions.reason IN ('dismissed', 'exposure_fatigue', 'muted', 'not_interested')
        THEN personal_pulse_suppressions.suppressed_until
        ELSE GREATEST(personal_pulse_suppressions.suppressed_until, excluded.suppressed_until)
    END,
    updated_at = excluded.updated_at
RETURNING
    id,
    tenant_id,
    owner_actor_id,
    topic_key,
    entity_anchors,
    reason,
    exposure_count,
    suppressed_until,
    created_at,
    updated_at;

-- name: RecordPersonalPulseTopicExposure :one
INSERT INTO public.personal_pulse_suppressions (
    id,
    tenant_id,
    owner_actor_id,
    topic_key,
    entity_anchors,
    reason,
    exposure_count,
    suppressed_until,
    created_at,
    updated_at
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,
    sqlc.arg(topic_key)::text,
    sqlc.arg(entity_anchors)::jsonb,
    'exposure_fatigue',
    1,
    sqlc.arg(initial_until)::timestamptz,
    sqlc.arg(now_at)::timestamptz,
    sqlc.arg(now_at)::timestamptz
)
ON CONFLICT (tenant_id, owner_actor_id, topic_key) DO UPDATE
SET exposure_count = personal_pulse_suppressions.exposure_count + 1,
    entity_anchors = CASE
        WHEN jsonb_array_length(excluded.entity_anchors) > 0 THEN excluded.entity_anchors
        ELSE personal_pulse_suppressions.entity_anchors
    END,
    suppressed_until = CASE
        WHEN personal_pulse_suppressions.exposure_count + 1 >= 2
             AND personal_pulse_suppressions.reason = 'exposure_fatigue'
        THEN GREATEST(personal_pulse_suppressions.suppressed_until, sqlc.arg(fatigue_until)::timestamptz)
        ELSE personal_pulse_suppressions.suppressed_until
    END,
    updated_at = excluded.updated_at
RETURNING
    id,
    tenant_id,
    owner_actor_id,
    topic_key,
    entity_anchors,
    reason,
    exposure_count,
    suppressed_until,
    created_at,
    updated_at;

-- name: DeletePersonalPulseSuppressionByTopic :exec
DELETE FROM public.personal_pulse_suppressions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND topic_key = sqlc.arg(topic_key)::text;

-- name: DeleteStalePersonalPulseCurationMutes :exec
-- Reconciles curation-sourced muted topics on UpdateCuration without touching
-- user-dismissed ideas, explicit moment mutes, or exposure-fatigue records.
DELETE FROM public.personal_pulse_suppressions
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND reason = 'curation_mute'
  AND NOT (topic_key = ANY(sqlc.arg(keep_topic_keys)::text[]));

-- name: GetOwnerPulseMemoryProfile :one
SELECT
    actor.display_name,
    coalesce(account.generation_language, '')::text AS generation_language,
    coalesce(mem.markdown, '')::text AS memory_markdown
FROM public.actors actor
LEFT JOIN public.accounts account
  ON account.id = actor.account_id
LEFT JOIN LATERAL (
    SELECT revision.markdown
    FROM public.user_memory_revisions revision
    WHERE revision.tenant_id = actor.tenant_id
      AND revision.owner_actor_id = actor.id
    ORDER BY revision.version DESC
    LIMIT 1
) mem ON true
WHERE actor.id = sqlc.arg(owner_actor_id)::text
  AND actor.tenant_id = sqlc.arg(tenant_id)::text;

-- name: ListPublishedPersonalWikiAllDirsForPulse :many
SELECT
    page.page_key,
    doc.id AS document_id,
    doc.title AS document_title,
    coalesce(nullif(body.markdown, ''), body.search_text)::text AS content,
    doc.updated_at
FROM public.personal_wikis wiki
JOIN public.document_wiki_pages page
    ON page.wiki_id = wiki.id
   AND page.tenant_id = wiki.tenant_id
JOIN public.document_context_bindings binding
    ON binding.document_id = page.document_id
   AND binding.wiki_id = wiki.id
   AND binding.tenant_id = wiki.tenant_id
   AND binding.binding_kind = 'wiki_page'
   AND binding.status = 'active'
JOIN public.documents doc
    ON doc.id = page.document_id
   AND doc.tenant_id = wiki.tenant_id
   AND doc.status = 'active'
JOIN public.document_texts body
    ON body.document_id = doc.id
   AND body.source_id = doc.current_version_id
   AND body.status = 'ready'
   AND (body.markdown <> '' OR body.search_text <> '')
LEFT JOIN public.wiki_page_display_states display
    ON display.tenant_id = wiki.tenant_id
   AND display.owner_actor_id = wiki.owner_actor_id
   AND display.page_key = regexp_replace(regexp_replace(trim(leading '/' FROM page.page_key), '\.md$', '', 'i'), '/index$', '', 'i')
WHERE wiki.tenant_id = sqlc.arg(tenant_id)::text
  AND wiki.owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND wiki.deleted_at IS NULL
  AND wiki.current_revision_id IS NOT NULL
  AND coalesce(display.state, 'keep') NOT IN ('hidden', 'archived')
  AND page.page_key NOT LIKE '%/index.md'
ORDER BY doc.updated_at DESC, page.page_key COLLATE "C"
LIMIT sqlc.arg(row_limit)::integer;

-- name: ListOwnerTrackingItemsForPulse :many
SELECT
    id,
    kind,
    content,
    due_at,
    coalesce(due_text, '')::text AS due_text,
    source_ref,
    source_date,
    status,
    created_at,
    updated_at
FROM memory_index.tracking_items
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND (
      status = 'open'
      OR updated_at >= sqlc.arg(done_since)::timestamptz
  )
ORDER BY
    CASE WHEN status = 'open' THEN 0 ELSE 1 END,
    due_at ASC NULLS LAST,
    updated_at DESC,
    id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: ListPulseOwnerMeetingMemos :many
-- Strictly owner-private memos from Anarlog Wave 1 (01047): never joins across
-- other owners even when capture_session_id is shared in a Room.
SELECT
    memo.capture_session_id,
    memo.memo_markdown,
    memo.updated_at
FROM public.meeting_memos memo
WHERE memo.tenant_id = sqlc.arg(tenant_id)::text
  AND memo.owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND memo.capture_session_id = ANY(sqlc.arg(capture_session_ids)::text[])
  AND char_length(btrim(memo.memo_markdown)) > 0
ORDER BY memo.updated_at DESC;

-- name: ListPulseOwnerMeetingSpeakerBindings :many
SELECT
    b.capture_session_id,
    b.speaker_id,
    b.display_name,
    coalesce(b.wiki_contact_id, '')::text AS wiki_contact_id,
    coalesce(b.contact_document_id, '')::text AS contact_document_id,
    b.is_self
FROM public.meeting_speaker_bindings b
WHERE b.tenant_id = sqlc.arg(tenant_id)::text
  AND b.owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND b.capture_session_id = ANY(sqlc.arg(capture_session_ids)::text[])
ORDER BY b.capture_session_id, b.is_self DESC, b.speaker_id;

-- name: ListRecentBidirectionalConversationsForPulse :many
-- Reads both the owner's messages and peer/agent replies in active Rooms where
-- the owner is a member so Pulse understands full conversational context.
SELECT
    msg.id,
    msg.room_id,
    coalesce(room.name, '')::text AS room_name,
    msg.author_actor_id,
    coalesce(author.display_name, '')::text AS author_display_name,
    author.kind::text AS author_kind,
    msg.body,
    msg.created_at
FROM public.messages msg
JOIN public.rooms room
  ON room.id = msg.room_id
 AND room.tenant_id = msg.tenant_id
 AND room.deleted_at IS NULL
 AND room.archived_at IS NULL
 AND NOT room.memory_excluded
JOIN public.room_members membership
  ON membership.tenant_id = msg.tenant_id
 AND membership.room_id = public.collaboration_membership_room_id(msg.room_id)
 AND membership.actor_id = sqlc.arg(owner_actor_id)::text
JOIN public.actors author
  ON author.id = msg.author_actor_id
 AND author.tenant_id = msg.tenant_id
WHERE msg.tenant_id = sqlc.arg(tenant_id)::text
  AND msg.message_kind = 'conversation'
  AND msg.card_context_message_id IS NULL
  AND char_length(btrim(msg.body)) >= 6
  AND NOT EXISTS (
    SELECT 1 FROM agent_runtime_inputs withdrawn
    WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=msg.id
      AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
      AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
  )
  AND NOT EXISTS (
      SELECT 1 FROM public.work_item_room_links work_room
      WHERE work_room.tenant_id = msg.tenant_id
        AND work_room.room_id = msg.room_id
        AND work_room.link_type = 'work'
  )
  AND msg.created_at >= sqlc.arg(start_at)::timestamptz
  AND msg.created_at < sqlc.arg(end_at)::timestamptz
ORDER BY msg.created_at DESC, msg.id DESC
LIMIT sqlc.arg(limit_rows)::integer;

-- name: ListPulseSynthesisCandidateOwners :many
-- Active human actors that have Pulse state, curation, goals, or ideas and may
-- be due for scheduled morning or incremental async synthesis. Excludes owners
-- ineligible for both paths (nightly disabled without an eligible incremental
-- window), currently in-flight synthesis watermarks, and owners with an active
-- River synthesis job, using deterministic NULL-safe keyset pagination.
--
-- Avoids scanning historical editions linearly (O(total_editions)) by using
-- single-entry Index-Only probes on personal_pulse_editions_owner_generated_idx
-- (tenant_id, owner_actor_id, generated_at DESC) and splitting cursor shapes
-- via mutually exclusive One-Time Filters:
--   1. NULL/mixed prefix (NOT (has_cursor AND cursor_has_generated_at)):
--      streams eligible owners in (null_window_eligible DESC, tenant_id, id)
--      order and stops probing via WindowAgg Run Condition as soon as
--      limit_rows NULL-history candidates are found, while probing each owner
--      at most once when fewer than limit_rows NULL-history candidates remain.
--   2. Timed cursor (has_cursor AND cursor_has_generated_at):
--      skips the NULL sort/window completely, drops disabled owners whenever
--      cursor_generated_at > incremental_cutoff, and pushes generated_at >=
--      cursor_generated_at directly into the Index-Only probe.
-- Accounts and tie-broken edition_day lookups run only on the <= limit_rows
-- winners after LIMIT using personal_pulse_editions_owner_generated_idx.
WITH null_or_mixed_candidates AS (
    SELECT
        p.tenant_id,
        p.owner_actor_id,
        p.account_id,
        p.auto_nightly_enabled,
        p.local_morning_hour,
        p.timezone,
        p.last_generated_at,
        p.synthesis_requested_at
    FROM (
        SELECT
            oo.tenant_id,
            oo.owner_actor_id,
            oo.account_id,
            oo.auto_nightly_enabled,
            oo.local_morning_hour,
            oo.timezone,
            latest.generated_at AS last_generated_at,
            oo.synthesis_requested_at,
            oo.null_window_eligible,
            count(CASE WHEN oo.null_window_eligible AND latest.generated_at IS NULL THEN 1 END) OVER (
                ORDER BY
                    oo.null_window_eligible DESC,
                    oo.tenant_id COLLATE "C" ASC,
                    oo.owner_actor_id COLLATE "C" ASC
                ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
            ) AS null_seen
        FROM (
            SELECT
                actor.tenant_id,
                actor.id AS owner_actor_id,
                actor.account_id,
                coalesce(cur.auto_nightly_enabled, true)::boolean AS auto_nightly_enabled,
                coalesce(cur.local_morning_hour, 7)::smallint AS local_morning_hour,
                coalesce(cur.timezone, 'UTC')::text AS timezone,
                st.synthesis_requested_at,
                (
                    coalesce(cur.auto_nightly_enabled, true) = true
                    AND (st.synthesis_requested_at IS NULL OR st.synthesis_requested_at < sqlc.arg(in_flight_cutoff)::timestamptz)
                    AND (
                        NOT sqlc.arg(has_cursor)::boolean
                        OR (actor.tenant_id COLLATE "C", actor.id COLLATE "C")
                           > (sqlc.arg(cursor_tenant_id)::text COLLATE "C", sqlc.arg(cursor_owner_actor_id)::text COLLATE "C")
                    )
                ) AS null_window_eligible
            FROM public.actors actor
            LEFT JOIN public.personal_pulse_curation cur
              ON cur.tenant_id = actor.tenant_id
             AND cur.owner_actor_id = actor.id
            LEFT JOIN public.personal_pulse_state st
              ON st.tenant_id = actor.tenant_id
             AND st.owner_actor_id = actor.id
            WHERE NOT (sqlc.arg(has_cursor)::boolean AND sqlc.arg(cursor_has_generated_at)::boolean)
              AND actor.kind = 'human'
              AND (
                  cur.owner_actor_id IS NOT NULL
                  OR st.owner_actor_id IS NOT NULL
                  OR EXISTS (
                      SELECT 1 FROM public.personal_goals g
                      WHERE g.tenant_id = actor.tenant_id AND g.owner_actor_id = actor.id AND g.status = 'active'
                  )
                  OR EXISTS (
                      SELECT 1 FROM public.personal_ideas i
                      WHERE i.tenant_id = actor.tenant_id AND i.owner_actor_id = actor.id AND i.status IN ('fresh', 'incubating')
                  )
              )
              AND NOT EXISTS (
                  SELECT 1
                  FROM public.river_job job
                  WHERE job.kind = 'maintenance.personal_pulse_synthesize'
                    AND job.args->>'tenant_id' = actor.tenant_id
                    AND job.args->>'owner_actor_id' = actor.id
                    AND job.state IN ('available', 'pending', 'retryable', 'running', 'scheduled')
              )
            ORDER BY
                (
                    coalesce(cur.auto_nightly_enabled, true) = true
                    AND (st.synthesis_requested_at IS NULL OR st.synthesis_requested_at < sqlc.arg(in_flight_cutoff)::timestamptz)
                    AND (
                        NOT sqlc.arg(has_cursor)::boolean
                        OR (actor.tenant_id COLLATE "C", actor.id COLLATE "C")
                           > (sqlc.arg(cursor_tenant_id)::text COLLATE "C", sqlc.arg(cursor_owner_actor_id)::text COLLATE "C")
                    )
                ) DESC,
                actor.tenant_id COLLATE "C" ASC,
                actor.id COLLATE "C" ASC
            OFFSET 0
        ) oo
        LEFT JOIN LATERAL (
            SELECT e.generated_at
            FROM public.personal_pulse_editions e
            WHERE e.tenant_id = oo.tenant_id
              AND e.owner_actor_id = oo.owner_actor_id
            ORDER BY e.generated_at DESC
            LIMIT 1
        ) latest ON true
    ) p
    WHERE p.null_seen < coalesce(sqlc.arg(limit_rows)::integer::bigint, 9223372036854775807::bigint)
      AND (
          p.auto_nightly_enabled = true
          OR (
              p.last_generated_at IS NOT NULL
              AND p.last_generated_at <= sqlc.arg(incremental_cutoff)::timestamptz
          )
      )
      AND NOT (
          p.synthesis_requested_at IS NOT NULL
          AND p.synthesis_requested_at >= sqlc.arg(in_flight_cutoff)::timestamptz
          AND (p.last_generated_at IS NULL OR p.synthesis_requested_at >= p.last_generated_at)
      )
      AND (
          NOT sqlc.arg(has_cursor)::boolean
          OR p.last_generated_at IS NOT NULL
          OR p.null_window_eligible
      )
    ORDER BY
        (p.last_generated_at IS NOT NULL) ASC,
        p.last_generated_at ASC NULLS FIRST,
        p.tenant_id COLLATE "C" ASC,
        p.owner_actor_id COLLATE "C" ASC
    LIMIT sqlc.arg(limit_rows)::integer
),
timed_cursor_candidates AS (
    SELECT
        eo.tenant_id,
        eo.owner_actor_id,
        eo.account_id,
        eo.auto_nightly_enabled,
        eo.local_morning_hour,
        eo.timezone,
        latest.generated_at AS last_generated_at,
        eo.synthesis_requested_at
    FROM (
        SELECT
            actor.tenant_id,
            actor.id AS owner_actor_id,
            actor.account_id,
            coalesce(cur.auto_nightly_enabled, true)::boolean AS auto_nightly_enabled,
            coalesce(cur.local_morning_hour, 7)::smallint AS local_morning_hour,
            coalesce(cur.timezone, 'UTC')::text AS timezone,
            st.synthesis_requested_at
        FROM public.actors actor
        LEFT JOIN public.personal_pulse_curation cur
          ON cur.tenant_id = actor.tenant_id
         AND cur.owner_actor_id = actor.id
        LEFT JOIN public.personal_pulse_state st
          ON st.tenant_id = actor.tenant_id
         AND st.owner_actor_id = actor.id
        WHERE (sqlc.arg(has_cursor)::boolean AND sqlc.arg(cursor_has_generated_at)::boolean)
          AND sqlc.narg(cursor_generated_at)::timestamptz IS NOT NULL
          AND actor.kind = 'human'
          AND (
              cur.owner_actor_id IS NOT NULL
              OR st.owner_actor_id IS NOT NULL
              OR EXISTS (
                  SELECT 1 FROM public.personal_goals g
                  WHERE g.tenant_id = actor.tenant_id AND g.owner_actor_id = actor.id AND g.status = 'active'
              )
              OR EXISTS (
                  SELECT 1 FROM public.personal_ideas i
                  WHERE i.tenant_id = actor.tenant_id AND i.owner_actor_id = actor.id AND i.status IN ('fresh', 'incubating')
              )
          )
          AND (
              coalesce(cur.auto_nightly_enabled, true) = true
              OR sqlc.narg(cursor_generated_at)::timestamptz <= sqlc.arg(incremental_cutoff)::timestamptz
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.river_job job
              WHERE job.kind = 'maintenance.personal_pulse_synthesize'
                AND job.args->>'tenant_id' = actor.tenant_id
                AND job.args->>'owner_actor_id' = actor.id
                AND job.state IN ('available', 'pending', 'retryable', 'running', 'scheduled')
          )
        OFFSET 0
    ) eo
    CROSS JOIN LATERAL (
        SELECT e.generated_at
        FROM public.personal_pulse_editions e
        WHERE e.tenant_id = eo.tenant_id
          AND e.owner_actor_id = eo.owner_actor_id
          AND e.generated_at >= sqlc.narg(cursor_generated_at)::timestamptz
        ORDER BY e.generated_at DESC
        LIMIT 1
    ) latest
    WHERE (
          eo.auto_nightly_enabled = true
          OR latest.generated_at <= sqlc.arg(incremental_cutoff)::timestamptz
      )
      AND (
          eo.synthesis_requested_at IS NULL
          OR eo.synthesis_requested_at < sqlc.arg(in_flight_cutoff)::timestamptz
          OR eo.synthesis_requested_at < latest.generated_at
      )
      AND (
          latest.generated_at > sqlc.narg(cursor_generated_at)::timestamptz
          OR (eo.tenant_id COLLATE "C", eo.owner_actor_id COLLATE "C")
             > (sqlc.arg(cursor_tenant_id)::text COLLATE "C", sqlc.arg(cursor_owner_actor_id)::text COLLATE "C")
      )
    ORDER BY
        latest.generated_at ASC,
        eo.tenant_id COLLATE "C" ASC,
        eo.owner_actor_id COLLATE "C" ASC
    LIMIT sqlc.arg(limit_rows)::integer
),
ranked AS (
    SELECT * FROM null_or_mixed_candidates
    UNION ALL
    SELECT * FROM timed_cursor_candidates
)
SELECT
    r.tenant_id,
    r.owner_actor_id,
    coalesce(account.generation_language, '')::text AS generation_language,
    r.auto_nightly_enabled,
    r.local_morning_hour,
    r.timezone,
    r.last_generated_at,
    latest_ed.edition_day AS last_edition_day,
    r.synthesis_requested_at
FROM ranked r
LEFT JOIN public.accounts account
  ON account.id = r.account_id
LEFT JOIN LATERAL (
    SELECT e.edition_day
    FROM public.personal_pulse_editions e
    WHERE r.last_generated_at IS NOT NULL
      AND e.tenant_id = r.tenant_id
      AND e.owner_actor_id = r.owner_actor_id
      AND e.generated_at >= r.last_generated_at
    ORDER BY e.generated_at DESC, e.edition_day DESC, e.locale ASC
    LIMIT 1
) latest_ed ON true
ORDER BY
    (r.last_generated_at IS NOT NULL) ASC,
    r.last_generated_at ASC NULLS FIRST,
    r.tenant_id COLLATE "C" ASC,
    r.owner_actor_id COLLATE "C" ASC;

-- name: CountOwnerPulseSignalsSince :one
-- Lightweight count of significant new signals since last synthesis to drive
-- the 6-hour throttled incremental refresh without scanning full payloads.
SELECT (
    (SELECT count(*) FROM public.meeting_memos m
     WHERE m.tenant_id = sqlc.arg(tenant_id)::text
       AND m.owner_actor_id = sqlc.arg(owner_actor_id)::text
       AND m.updated_at > sqlc.arg(since_at)::timestamptz)
    + (SELECT count(*) FROM memory_index.tracking_items ti
       WHERE ti.tenant_id = sqlc.arg(tenant_id)::text
         AND ti.owner_actor_id = sqlc.arg(owner_actor_id)::text
         AND ti.updated_at > sqlc.arg(since_at)::timestamptz)
    + (SELECT count(*) FROM public.work_items wi
       WHERE wi.tenant_id = sqlc.arg(tenant_id)::text
         AND wi.created_by_actor_id = sqlc.arg(owner_actor_id)::text
         AND wi.archived_at IS NULL
         AND wi.updated_at > sqlc.arg(since_at)::timestamptz)
    + (SELECT count(*) FROM public.pocket_notes pn
       WHERE pn.tenant_id = sqlc.arg(tenant_id)::text
         AND pn.owner_actor_id = sqlc.arg(owner_actor_id)::text
         AND pn.updated_at > sqlc.arg(since_at)::timestamptz)
)::bigint AS signal_count;
