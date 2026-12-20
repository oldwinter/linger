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
    locale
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
    locale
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
    locale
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
    locale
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
    sqlc.arg(locale)::text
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
    locale;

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
    updated_at,
    locale;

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
    locale;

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
    moments_synthesis_json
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
    moments_synthesis_json;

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
            AND registration.created_by_actor_id = sqlc.arg(owner_actor_id)::text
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
