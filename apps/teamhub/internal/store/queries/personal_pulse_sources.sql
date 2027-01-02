-- name: ListPulseFinalizedMeetingsWithNotesInRange :many
WITH member_rooms AS MATERIALIZED (
    SELECT
        room.id,
        room.parent_room_id,
        membership.membership_epoch_id,
        GREATEST(
            membership.joined_at,
            COALESCE(parent_floor.updated_at, membership.joined_at),
            COALESCE(
                (
                    SELECT MAX(rejoin_ev.occurred_at)
                    FROM public.room_events rejoin_ev
                    WHERE rejoin_ev.room_id = membership.room_id
                      AND rejoin_ev.tenant_id = membership.tenant_id
                      AND rejoin_ev.resource_id = membership.actor_id
                      AND rejoin_ev.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
                      AND rejoin_ev.event_type = ANY (ARRAY['room.member.removed'::text, 'room.participation.changed'::text, 'room.member.added'::text])
                      AND (
                          rejoin_ev.event_type <> 'room.participation.changed'::text
                          OR rejoin_ev.payload ->> 'status' IN ('left', 'joined')
                      )
                ),
                membership.joined_at
            )
        ) AS joined_at,
        coalesce(parent_floor.floor_room_seq, 0)::bigint AS parent_floor_seq,
        (
            parent_floor.updated_at IS NOT NULL
            OR (
                coalesce(parent_floor.floor_room_seq, 0) > 0
                AND (
                    EXISTS (
                        SELECT 1
                        FROM public.room_member_states prior_departure
                        WHERE prior_departure.room_id = membership.room_id
                          AND prior_departure.actor_id = membership.actor_id
                          AND prior_departure.left_at IS NOT NULL
                          AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_removed
                        WHERE prior_removed.room_id = membership.room_id
                          AND prior_removed.tenant_id = membership.tenant_id
                          AND prior_removed.event_type = 'room.member.removed'
                          AND prior_removed.resource_id = membership.actor_id
                          AND prior_removed.room_seq <= parent_floor.floor_room_seq
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_added
                        WHERE prior_added.room_id = membership.room_id
                          AND prior_added.tenant_id = membership.tenant_id
                          AND prior_added.event_type = 'room.member.added'
                          AND prior_added.resource_id = membership.actor_id
                        OFFSET 1
                        LIMIT 1
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_left
                        WHERE prior_left.room_id = membership.room_id
                          AND prior_left.tenant_id = membership.tenant_id
                          AND prior_left.event_type = 'room.participation.changed'
                          AND prior_left.resource_id = membership.actor_id
                          AND prior_left.payload ->> 'status' = 'left'
                          AND prior_left.room_seq <= parent_floor.floor_room_seq
                    )
                )
            )
        )::boolean AS has_parent_rejoin_floor
    FROM public.room_members membership
    JOIN public.rooms room
      ON room.id = membership.room_id
     AND room.tenant_id = membership.tenant_id
    LEFT JOIN public.room_membership_event_floors parent_floor
      ON parent_floor.membership_epoch_id = membership.membership_epoch_id
     AND parent_floor.room_id = membership.room_id
    WHERE membership.actor_id = sqlc.arg(owner_actor_id)::text
      AND membership.tenant_id = sqlc.arg(tenant_id)::text
      AND room.deleted_at IS NULL
      AND room.deletion_started_at IS NULL
      AND NOT EXISTS (
          SELECT 1
          FROM public.room_member_states departed
          WHERE departed.room_id = membership.room_id
            AND departed.actor_id = membership.actor_id
            AND departed.participation_epoch_id = membership.membership_epoch_id
            AND departed.left_at IS NOT NULL
      )
),
accessible_rooms AS (
    SELECT
        mr.id AS room_id,
        mr.joined_at AS floor_joined_at,
        mr.parent_floor_seq AS target_floor_seq,
        mr.has_parent_rejoin_floor AS rejoin_floor_active
    FROM member_rooms mr
    WHERE mr.parent_room_id IS NULL
    UNION ALL
    SELECT
        thread.id AS room_id,
        GREATEST(mr.joined_at, COALESCE(thread_floor.updated_at, mr.joined_at)) AS floor_joined_at,
        coalesce(thread_floor.floor_room_seq, 0)::bigint AS target_floor_seq,
        (
            mr.has_parent_rejoin_floor
            OR thread_floor.updated_at IS NOT NULL
            OR (
                coalesce(thread_floor.floor_room_seq, 0) > 0
                AND (
                    EXISTS (
                        SELECT 1
                        FROM public.room_member_states prior_departure
                        WHERE prior_departure.room_id = mr.id
                          AND prior_departure.actor_id = sqlc.arg(owner_actor_id)::text
                          AND prior_departure.left_at IS NOT NULL
                          AND prior_departure.participation_epoch_id IS DISTINCT FROM mr.membership_epoch_id
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_added
                        WHERE prior_added.room_id = mr.id
                          AND prior_added.tenant_id = sqlc.arg(tenant_id)::text
                          AND prior_added.event_type = 'room.member.added'
                          AND prior_added.resource_id = sqlc.arg(owner_actor_id)::text
                        OFFSET 1
                        LIMIT 1
                    )
                )
            )
        )::boolean AS rejoin_floor_active
    FROM member_rooms mr
    JOIN public.rooms thread
      ON thread.parent_room_id = mr.id
     AND mr.parent_room_id IS NULL
     AND thread.parent_room_id IS NOT NULL
     AND thread.tenant_id = sqlc.arg(tenant_id)::text
     AND thread.deleted_at IS NULL
     AND thread.deletion_started_at IS NULL
    LEFT JOIN public.room_membership_event_floors thread_floor
      ON thread_floor.membership_epoch_id = mr.membership_epoch_id
     AND thread_floor.room_id = thread.id
)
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
FROM accessible_rooms accessible
JOIN public.capture_sessions capture
  ON capture.room_id = accessible.room_id
 AND capture.tenant_id = sqlc.arg(tenant_id)::text
WHERE capture.status = 'finalized'
  AND capture.hidden_at IS NULL
  AND (
      NOT accessible.rejoin_floor_active
      OR (
          CASE
              WHEN accessible.target_floor_seq > 0 THEN
                  COALESCE(
                      (
                          SELECT cap_ev.room_seq > accessible.target_floor_seq
                          FROM public.room_events cap_ev
                          WHERE cap_ev.room_id = capture.room_id
                            AND cap_ev.tenant_id = capture.tenant_id
                            AND cap_ev.event_type = 'capture.session.changed'
                            AND cap_ev.payload ->> 'status' = 'starting'
                            AND cap_ev.resource_id = capture.id
                          ORDER BY cap_ev.room_seq ASC
                          LIMIT 1
                      ),
                      capture.created_at >= accessible.floor_joined_at
                  )
              ELSE
                  capture.created_at >= accessible.floor_joined_at
          END
      )
  )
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
WITH member_rooms AS MATERIALIZED (
    SELECT
        room.id,
        room.name,
        room.parent_room_id,
        membership.membership_epoch_id,
        GREATEST(
            membership.joined_at,
            COALESCE(parent_floor.updated_at, membership.joined_at),
            COALESCE(
                (
                    SELECT MAX(rejoin_ev.occurred_at)
                    FROM public.room_events rejoin_ev
                    WHERE rejoin_ev.room_id = membership.room_id
                      AND rejoin_ev.tenant_id = membership.tenant_id
                      AND rejoin_ev.resource_id = membership.actor_id
                      AND rejoin_ev.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
                      AND rejoin_ev.event_type = ANY (ARRAY['room.member.removed'::text, 'room.participation.changed'::text, 'room.member.added'::text])
                      AND (
                          rejoin_ev.event_type <> 'room.participation.changed'::text
                          OR rejoin_ev.payload ->> 'status' IN ('left', 'joined')
                      )
                ),
                membership.joined_at
            )
        ) AS joined_at,
        coalesce(parent_floor.floor_room_seq, 0)::bigint AS parent_floor_seq,
        (
            parent_floor.updated_at IS NOT NULL
            OR (
                coalesce(parent_floor.floor_room_seq, 0) > 0
                AND (
                    EXISTS (
                        SELECT 1
                        FROM public.room_member_states prior_departure
                        WHERE prior_departure.room_id = membership.room_id
                          AND prior_departure.actor_id = membership.actor_id
                          AND prior_departure.left_at IS NOT NULL
                          AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_removed
                        WHERE prior_removed.room_id = membership.room_id
                          AND prior_removed.tenant_id = membership.tenant_id
                          AND prior_removed.event_type = 'room.member.removed'
                          AND prior_removed.resource_id = membership.actor_id
                          AND prior_removed.room_seq <= parent_floor.floor_room_seq
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_added
                        WHERE prior_added.room_id = membership.room_id
                          AND prior_added.tenant_id = membership.tenant_id
                          AND prior_added.event_type = 'room.member.added'
                          AND prior_added.resource_id = membership.actor_id
                        OFFSET 1
                        LIMIT 1
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_left
                        WHERE prior_left.room_id = membership.room_id
                          AND prior_left.tenant_id = membership.tenant_id
                          AND prior_left.event_type = 'room.participation.changed'
                          AND prior_left.resource_id = membership.actor_id
                          AND prior_left.payload ->> 'status' = 'left'
                          AND prior_left.room_seq <= parent_floor.floor_room_seq
                    )
                )
            )
        )::boolean AS has_parent_rejoin_floor
    FROM public.room_members membership
    JOIN public.rooms room
      ON room.id = membership.room_id
     AND room.tenant_id = membership.tenant_id
    LEFT JOIN public.room_membership_event_floors parent_floor
      ON parent_floor.membership_epoch_id = membership.membership_epoch_id
     AND parent_floor.room_id = membership.room_id
    WHERE membership.actor_id = sqlc.arg(owner_actor_id)::text
      AND membership.tenant_id = sqlc.arg(tenant_id)::text
      AND room.deleted_at IS NULL
      AND room.deletion_started_at IS NULL
      AND room.archived_at IS NULL
      AND NOT room.memory_excluded
      AND NOT EXISTS (
          SELECT 1
          FROM public.room_member_states departed
          WHERE departed.room_id = membership.room_id
            AND departed.actor_id = membership.actor_id
            AND departed.participation_epoch_id = membership.membership_epoch_id
            AND departed.left_at IS NOT NULL
      )
),
accessible_rooms AS (
    SELECT
        mr.id AS room_id,
        mr.name AS room_name,
        mr.joined_at AS floor_joined_at,
        mr.parent_floor_seq AS target_floor_seq,
        mr.has_parent_rejoin_floor AS rejoin_floor_active
    FROM member_rooms mr
    WHERE mr.parent_room_id IS NULL
    UNION ALL
    SELECT
        thread.id AS room_id,
        thread.name AS room_name,
        GREATEST(mr.joined_at, COALESCE(thread_floor.updated_at, mr.joined_at)) AS floor_joined_at,
        coalesce(thread_floor.floor_room_seq, 0)::bigint AS target_floor_seq,
        (
            mr.has_parent_rejoin_floor
            OR thread_floor.updated_at IS NOT NULL
            OR (
                coalesce(thread_floor.floor_room_seq, 0) > 0
                AND (
                    EXISTS (
                        SELECT 1
                        FROM public.room_member_states prior_departure
                        WHERE prior_departure.room_id = mr.id
                          AND prior_departure.actor_id = sqlc.arg(owner_actor_id)::text
                          AND prior_departure.left_at IS NOT NULL
                          AND prior_departure.participation_epoch_id IS DISTINCT FROM mr.membership_epoch_id
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_added
                        WHERE prior_added.room_id = mr.id
                          AND prior_added.tenant_id = sqlc.arg(tenant_id)::text
                          AND prior_added.event_type = 'room.member.added'
                          AND prior_added.resource_id = sqlc.arg(owner_actor_id)::text
                        OFFSET 1
                        LIMIT 1
                    )
                )
            )
        )::boolean AS rejoin_floor_active
    FROM member_rooms mr
    JOIN public.rooms thread
      ON thread.parent_room_id = mr.id
     AND mr.parent_room_id IS NULL
     AND thread.parent_room_id IS NOT NULL
     AND thread.tenant_id = sqlc.arg(tenant_id)::text
     AND thread.deleted_at IS NULL
     AND thread.deletion_started_at IS NULL
     AND thread.archived_at IS NULL
     AND NOT thread.memory_excluded
    LEFT JOIN public.room_membership_event_floors thread_floor
      ON thread_floor.membership_epoch_id = mr.membership_epoch_id
     AND thread_floor.room_id = thread.id
)
SELECT
    msg.id,
    msg.room_id,
    coalesce(accessible.room_name, '')::text AS room_name,
    msg.author_actor_id,
    msg.body,
    msg.created_at
FROM accessible_rooms accessible
JOIN public.messages msg
  ON msg.room_id = accessible.room_id
 AND msg.tenant_id = sqlc.arg(tenant_id)::text
WHERE msg.author_actor_id = sqlc.arg(owner_actor_id)::text
  AND msg.message_kind = 'conversation'
  AND msg.card_context_message_id IS NULL
  AND char_length(btrim(msg.body)) >= 6
  AND (
      NOT accessible.rejoin_floor_active
      OR (
          CASE
              WHEN accessible.target_floor_seq > 0 AND msg.room_seq IS NOT NULL THEN
                  msg.room_seq > accessible.target_floor_seq
              WHEN accessible.target_floor_seq > 0 AND msg.room_seq IS NULL THEN
                  COALESCE(
                      (
                          SELECT msg_ev.room_seq > accessible.target_floor_seq
                          FROM public.room_events msg_ev
                          WHERE msg_ev.tenant_id = msg.tenant_id
                            AND msg_ev.room_id = msg.room_id
                            AND msg_ev.event_type = 'message.created'
                            AND msg_ev.resource_id = msg.id
                          ORDER BY msg_ev.room_seq ASC
                          LIMIT 1
                      ),
                      msg.created_at >= accessible.floor_joined_at
                  )
              ELSE
                  msg.created_at >= accessible.floor_joined_at
          END
      )
  )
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
WITH member_rooms AS MATERIALIZED (
    SELECT
        room.id,
        room.parent_room_id,
        membership.membership_epoch_id,
        GREATEST(
            membership.joined_at,
            COALESCE(parent_floor.updated_at, membership.joined_at),
            COALESCE(
                (
                    SELECT MAX(rejoin_ev.occurred_at)
                    FROM public.room_events rejoin_ev
                    WHERE rejoin_ev.room_id = membership.room_id
                      AND rejoin_ev.tenant_id = membership.tenant_id
                      AND rejoin_ev.resource_id = membership.actor_id
                      AND rejoin_ev.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
                      AND rejoin_ev.event_type = ANY (ARRAY['room.member.removed'::text, 'room.participation.changed'::text, 'room.member.added'::text])
                      AND (
                          rejoin_ev.event_type <> 'room.participation.changed'::text
                          OR rejoin_ev.payload ->> 'status' IN ('left', 'joined')
                      )
                ),
                membership.joined_at
            )
        ) AS joined_at,
        coalesce(parent_floor.floor_room_seq, 0)::bigint AS parent_floor_seq,
        (
            parent_floor.updated_at IS NOT NULL
            OR (
                coalesce(parent_floor.floor_room_seq, 0) > 0
                AND (
                    EXISTS (
                        SELECT 1
                        FROM public.room_member_states prior_departure
                        WHERE prior_departure.room_id = membership.room_id
                          AND prior_departure.actor_id = membership.actor_id
                          AND prior_departure.left_at IS NOT NULL
                          AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_removed
                        WHERE prior_removed.room_id = membership.room_id
                          AND prior_removed.tenant_id = membership.tenant_id
                          AND prior_removed.event_type = 'room.member.removed'
                          AND prior_removed.resource_id = membership.actor_id
                          AND prior_removed.room_seq <= parent_floor.floor_room_seq
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_added
                        WHERE prior_added.room_id = membership.room_id
                          AND prior_added.tenant_id = membership.tenant_id
                          AND prior_added.event_type = 'room.member.added'
                          AND prior_added.resource_id = membership.actor_id
                        OFFSET 1
                        LIMIT 1
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_left
                        WHERE prior_left.room_id = membership.room_id
                          AND prior_left.tenant_id = membership.tenant_id
                          AND prior_left.event_type = 'room.participation.changed'
                          AND prior_left.resource_id = membership.actor_id
                          AND prior_left.payload ->> 'status' = 'left'
                          AND prior_left.room_seq <= parent_floor.floor_room_seq
                    )
                )
            )
        )::boolean AS has_parent_rejoin_floor
    FROM public.room_members membership
    JOIN public.rooms room
      ON room.id = membership.room_id
     AND room.tenant_id = membership.tenant_id
    LEFT JOIN public.room_membership_event_floors parent_floor
      ON parent_floor.membership_epoch_id = membership.membership_epoch_id
     AND parent_floor.room_id = membership.room_id
    WHERE membership.actor_id = sqlc.arg(owner_actor_id)::text
      AND membership.tenant_id = sqlc.arg(tenant_id)::text
      AND room.deleted_at IS NULL
      AND room.deletion_started_at IS NULL
      AND NOT EXISTS (
          SELECT 1
          FROM public.room_member_states departed
          WHERE departed.room_id = membership.room_id
            AND departed.actor_id = membership.actor_id
            AND departed.participation_epoch_id = membership.membership_epoch_id
            AND departed.left_at IS NOT NULL
      )
),
accessible_rooms AS (
    SELECT
        mr.id AS room_id,
        mr.joined_at AS floor_joined_at,
        mr.parent_floor_seq AS target_floor_seq,
        mr.has_parent_rejoin_floor AS rejoin_floor_active
    FROM member_rooms mr
    WHERE mr.parent_room_id IS NULL
    UNION ALL
    SELECT
        thread.id AS room_id,
        GREATEST(mr.joined_at, COALESCE(thread_floor.updated_at, mr.joined_at)) AS floor_joined_at,
        coalesce(thread_floor.floor_room_seq, 0)::bigint AS target_floor_seq,
        (
            mr.has_parent_rejoin_floor
            OR thread_floor.updated_at IS NOT NULL
            OR (
                coalesce(thread_floor.floor_room_seq, 0) > 0
                AND (
                    EXISTS (
                        SELECT 1
                        FROM public.room_member_states prior_departure
                        WHERE prior_departure.room_id = mr.id
                          AND prior_departure.actor_id = sqlc.arg(owner_actor_id)::text
                          AND prior_departure.left_at IS NOT NULL
                          AND prior_departure.participation_epoch_id IS DISTINCT FROM mr.membership_epoch_id
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_added
                        WHERE prior_added.room_id = mr.id
                          AND prior_added.tenant_id = sqlc.arg(tenant_id)::text
                          AND prior_added.event_type = 'room.member.added'
                          AND prior_added.resource_id = sqlc.arg(owner_actor_id)::text
                        OFFSET 1
                        LIMIT 1
                    )
                )
            )
        )::boolean AS rejoin_floor_active
    FROM member_rooms mr
    JOIN public.rooms thread
      ON thread.parent_room_id = mr.id
     AND mr.parent_room_id IS NULL
     AND thread.parent_room_id IS NOT NULL
     AND thread.tenant_id = sqlc.arg(tenant_id)::text
     AND thread.deleted_at IS NULL
     AND thread.deletion_started_at IS NULL
    LEFT JOIN public.room_membership_event_floors thread_floor
      ON thread_floor.membership_epoch_id = mr.membership_epoch_id
     AND thread_floor.room_id = thread.id
)
SELECT
    run.id,
    run.routine_id,
    run.room_id,
    reminder.name AS routine_name,
    run.status,
    run.summary,
    run.error_message,
    coalesce(run.finished_at, run.started_at)::timestamptz AS event_at
FROM accessible_rooms accessible
JOIN public.routine_runs run
  ON run.room_id = accessible.room_id
 AND run.tenant_id = sqlc.arg(tenant_id)::text
JOIN public.room_reminders reminder
  ON reminder.id = run.routine_id
 AND reminder.tenant_id = run.tenant_id
WHERE run.status IN ('succeeded', 'failed')
  AND (run.status = 'failed' OR char_length(btrim(run.summary)) >= 10)
  AND (
      NOT accessible.rejoin_floor_active
      OR (
          run.started_at >= accessible.floor_joined_at
          AND (
              accessible.target_floor_seq = 0
              OR run.message_id IS NULL
              OR NOT EXISTS (
                  SELECT 1
                  FROM public.messages run_msg
                  WHERE run_msg.id = run.message_id
                    AND run_msg.tenant_id = run.tenant_id
                    AND run_msg.room_id = run.room_id
                    AND run_msg.room_seq IS NOT NULL
                    AND run_msg.room_seq <= accessible.target_floor_seq
              )
          )
      )
  )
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
-- the owner is an active (non-departed) member so Pulse understands full
-- conversational context without leaking departed, deleting, or gap-window
-- records from before a rejoin epoch floor.
WITH member_rooms AS MATERIALIZED (
    SELECT
        room.id,
        room.name,
        room.parent_room_id,
        membership.membership_epoch_id,
        GREATEST(
            membership.joined_at,
            COALESCE(parent_floor.updated_at, membership.joined_at),
            COALESCE(
                (
                    SELECT MAX(rejoin_ev.occurred_at)
                    FROM public.room_events rejoin_ev
                    WHERE rejoin_ev.room_id = membership.room_id
                      AND rejoin_ev.tenant_id = membership.tenant_id
                      AND rejoin_ev.resource_id = membership.actor_id
                      AND rejoin_ev.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
                      AND rejoin_ev.event_type = ANY (ARRAY['room.member.removed'::text, 'room.participation.changed'::text, 'room.member.added'::text])
                      AND (
                          rejoin_ev.event_type <> 'room.participation.changed'::text
                          OR rejoin_ev.payload ->> 'status' IN ('left', 'joined')
                      )
                ),
                membership.joined_at
            )
        ) AS joined_at,
        coalesce(parent_floor.floor_room_seq, 0)::bigint AS parent_floor_seq,
        (
            parent_floor.updated_at IS NOT NULL
            OR (
                coalesce(parent_floor.floor_room_seq, 0) > 0
                AND (
                    EXISTS (
                        SELECT 1
                        FROM public.room_member_states prior_departure
                        WHERE prior_departure.room_id = membership.room_id
                          AND prior_departure.actor_id = membership.actor_id
                          AND prior_departure.left_at IS NOT NULL
                          AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_removed
                        WHERE prior_removed.room_id = membership.room_id
                          AND prior_removed.tenant_id = membership.tenant_id
                          AND prior_removed.event_type = 'room.member.removed'
                          AND prior_removed.resource_id = membership.actor_id
                          AND prior_removed.room_seq <= parent_floor.floor_room_seq
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_added
                        WHERE prior_added.room_id = membership.room_id
                          AND prior_added.tenant_id = membership.tenant_id
                          AND prior_added.event_type = 'room.member.added'
                          AND prior_added.resource_id = membership.actor_id
                        OFFSET 1
                        LIMIT 1
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_left
                        WHERE prior_left.room_id = membership.room_id
                          AND prior_left.tenant_id = membership.tenant_id
                          AND prior_left.event_type = 'room.participation.changed'
                          AND prior_left.resource_id = membership.actor_id
                          AND prior_left.payload ->> 'status' = 'left'
                          AND prior_left.room_seq <= parent_floor.floor_room_seq
                    )
                )
            )
        )::boolean AS has_parent_rejoin_floor
    FROM public.room_members membership
    JOIN public.rooms room
      ON room.id = membership.room_id
     AND room.tenant_id = membership.tenant_id
    LEFT JOIN public.room_membership_event_floors parent_floor
      ON parent_floor.membership_epoch_id = membership.membership_epoch_id
     AND parent_floor.room_id = membership.room_id
    WHERE membership.actor_id = sqlc.arg(owner_actor_id)::text
      AND membership.tenant_id = sqlc.arg(tenant_id)::text
      AND room.deleted_at IS NULL
      AND room.deletion_started_at IS NULL
      AND room.archived_at IS NULL
      AND NOT room.memory_excluded
      AND NOT EXISTS (
          SELECT 1
          FROM public.room_member_states departed
          WHERE departed.room_id = membership.room_id
            AND departed.actor_id = membership.actor_id
            AND departed.participation_epoch_id = membership.membership_epoch_id
            AND departed.left_at IS NOT NULL
      )
      AND NOT EXISTS (
          SELECT 1
          FROM public.work_item_room_links work_room
          WHERE work_room.tenant_id = room.tenant_id
            AND work_room.room_id = room.id
            AND work_room.link_type = 'work'
      )
),
accessible_rooms AS (
    SELECT
        mr.id AS room_id,
        mr.name AS room_name,
        mr.joined_at AS floor_joined_at,
        mr.parent_floor_seq AS target_floor_seq,
        mr.has_parent_rejoin_floor AS rejoin_floor_active
    FROM member_rooms mr
    WHERE mr.parent_room_id IS NULL
    UNION ALL
    SELECT
        thread.id AS room_id,
        thread.name AS room_name,
        GREATEST(mr.joined_at, COALESCE(thread_floor.updated_at, mr.joined_at)) AS floor_joined_at,
        coalesce(thread_floor.floor_room_seq, 0)::bigint AS target_floor_seq,
        (
            mr.has_parent_rejoin_floor
            OR thread_floor.updated_at IS NOT NULL
            OR (
                coalesce(thread_floor.floor_room_seq, 0) > 0
                AND (
                    EXISTS (
                        SELECT 1
                        FROM public.room_member_states prior_departure
                        WHERE prior_departure.room_id = mr.id
                          AND prior_departure.actor_id = sqlc.arg(owner_actor_id)::text
                          AND prior_departure.left_at IS NOT NULL
                          AND prior_departure.participation_epoch_id IS DISTINCT FROM mr.membership_epoch_id
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_events prior_added
                        WHERE prior_added.room_id = mr.id
                          AND prior_added.tenant_id = sqlc.arg(tenant_id)::text
                          AND prior_added.event_type = 'room.member.added'
                          AND prior_added.resource_id = sqlc.arg(owner_actor_id)::text
                        OFFSET 1
                        LIMIT 1
                    )
                )
            )
        )::boolean AS rejoin_floor_active
    FROM member_rooms mr
    JOIN public.rooms thread
      ON thread.parent_room_id = mr.id
     AND mr.parent_room_id IS NULL
     AND thread.parent_room_id IS NOT NULL
     AND thread.tenant_id = sqlc.arg(tenant_id)::text
     AND thread.deleted_at IS NULL
     AND thread.deletion_started_at IS NULL
     AND thread.archived_at IS NULL
     AND NOT thread.memory_excluded
    LEFT JOIN public.room_membership_event_floors thread_floor
      ON thread_floor.membership_epoch_id = mr.membership_epoch_id
     AND thread_floor.room_id = thread.id
    WHERE NOT EXISTS (
        SELECT 1
        FROM public.work_item_room_links work_room
        WHERE work_room.tenant_id = thread.tenant_id
          AND work_room.room_id = thread.id
          AND work_room.link_type = 'work'
    )
)
SELECT
    msg.id,
    msg.room_id,
    coalesce(accessible.room_name, '')::text AS room_name,
    msg.author_actor_id,
    coalesce(author.display_name, '')::text AS author_display_name,
    author.kind::text AS author_kind,
    msg.body,
    msg.created_at
FROM accessible_rooms accessible
JOIN public.messages msg
  ON msg.room_id = accessible.room_id
 AND msg.tenant_id = sqlc.arg(tenant_id)::text
JOIN public.actors author
  ON author.id = msg.author_actor_id
 AND author.tenant_id = msg.tenant_id
WHERE msg.message_kind = 'conversation'
  AND msg.card_context_message_id IS NULL
  AND char_length(btrim(msg.body)) >= 6
  AND (
      NOT accessible.rejoin_floor_active
      OR (
          CASE
              WHEN accessible.target_floor_seq > 0 AND msg.room_seq IS NOT NULL THEN
                  msg.room_seq > accessible.target_floor_seq
              WHEN accessible.target_floor_seq > 0 AND msg.room_seq IS NULL THEN
                  COALESCE(
                      (
                          SELECT msg_ev.room_seq > accessible.target_floor_seq
                          FROM public.room_events msg_ev
                          WHERE msg_ev.tenant_id = msg.tenant_id
                            AND msg_ev.room_id = msg.room_id
                            AND msg_ev.event_type = 'message.created'
                            AND msg_ev.resource_id = msg.id
                          ORDER BY msg_ev.room_seq ASC
                          LIMIT 1
                      ),
                      msg.created_at >= accessible.floor_joined_at
                  )
              ELSE
                  msg.created_at >= accessible.floor_joined_at
          END
      )
  )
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
