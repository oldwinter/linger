-- +goose Up
-- Security 4xP1 follow-up (#3524):
-- 1. Track explicit rejoin timestamps on public.room_membership_event_floors
--    (updated_at) and add lean partial indexes so enterprise membership,
--    rejoin-event floor, and conversation message lookups stay zero-spill.
-- 2. Harden capture rejoin floor predicates across subject_recordings,
--    resolve_human_document_access_v2, resolve_human_documents_access_v2,
--    resolve_agent_document_access_v2, and human_can_read_document so both
--    voluntary rejoins and historical pre-01062 rows with stale joined_at
--    cannot leak root or thread gap captures.
-- 3. Harden all 6 sibling memory_source surfaces (another_me_subjects,
--    subject_rooms, conversation_messages, personal_documents,
--    personal_document_markdown, proactive_exchanges) and introduce
--    per-subject memory_source.subject_conversation_messages for shared-room
--    multi-subject isolation.

ALTER TABLE public.room_membership_event_floors
    ADD COLUMN IF NOT EXISTS updated_at timestamp with time zone;

CREATE INDEX IF NOT EXISTS idx_enterprise_memberships_tenant_actor_inactive
    ON public.enterprise_memberships (tenant_id, actor_id)
    WHERE actor_id IS NOT NULL AND status <> 'active'::text;

CREATE INDEX IF NOT EXISTS idx_enterprise_memberships_tenant_account_inactive
    ON public.enterprise_memberships (tenant_id, account_id)
    WHERE status <> 'active'::text;

CREATE INDEX IF NOT EXISTS idx_room_events_membership_rejoin_lookup
    ON public.room_events (tenant_id, room_id, resource_id, room_seq)
    INCLUDE (event_type, occurred_at)
    WHERE event_type = ANY (ARRAY['room.member.removed'::text, 'room.participation.changed'::text, 'room.member.added'::text]);

CREATE INDEX IF NOT EXISTS idx_messages_room_conversation_seq
    ON public.messages (tenant_id, room_id, room_seq, created_at, id)
    WHERE message_kind = 'conversation'::text;

-- 1. Harden memory_source.another_me_subjects: exclude non-active enterprise
-- members (matching both actor_id and account_id, including actor_id IS NULL).
CREATE OR REPLACE VIEW memory_source.another_me_subjects AS
 SELECT registration.tenant_id,
    registration.actor_id AS agent_actor_id,
    registration.agent_management_id,
    agent_actor.display_name AS agent_display_name,
    registration.represented_human_actor_id,
    human_actor.display_name AS represented_human_display_name,
    human_actor.account_id AS represented_human_account_id,
    profile_current.revision_id AS user_profile_revision_id,
    profile_revision.markdown AS user_profile_markdown,
    ((human_actor.account_id IS NOT NULL))::boolean AS human_is_tenant_member
   FROM ((((public.agent_registrations registration
     JOIN public.actors agent_actor ON (((agent_actor.id = registration.actor_id) AND (agent_actor.tenant_id = registration.tenant_id))))
     JOIN public.actors human_actor ON (((human_actor.id = registration.represented_human_actor_id) AND (human_actor.tenant_id = registration.tenant_id) AND (human_actor.kind = 'human'::text))))
     LEFT JOIN public.personal_profile_currents profile_current ON (((profile_current.tenant_id = registration.tenant_id) AND (profile_current.owner_actor_id = registration.represented_human_actor_id))))
     LEFT JOIN public.personal_profile_revisions profile_revision ON ((profile_revision.id = profile_current.revision_id)))
  WHERE ((registration.agent_type = 'anotherme'::text)
    AND (registration.status = 'active'::text)
    AND (NOT EXISTS (
        SELECT 1
        FROM public.enterprise_memberships em
        WHERE em.tenant_id = human_actor.tenant_id
          AND em.actor_id = human_actor.id
          AND em.status <> 'active'::text
    ))
    AND (NOT EXISTS (
        SELECT 1
        FROM public.enterprise_memberships em
        WHERE em.tenant_id = human_actor.tenant_id
          AND human_actor.account_id IS NOT NULL
          AND em.account_id = human_actor.account_id
          AND em.status <> 'active'::text
    )));

-- 2. Harden memory_source.subject_recordings rejoin floor timestamp fallback
-- (inherits hardened another_me_subjects; meeting_summary_inputs inherits this).
CREATE OR REPLACE VIEW memory_source.subject_recordings AS
 SELECT subject.agent_management_id,
    capture.id AS capture_id,
    capture.tenant_id,
    capture.room_id,
    room.name AS room_name,
    version.document_id,
    version.id AS version_id,
    version.sha256,
    version.size_bytes,
    capture.created_at AS started_at,
    GREATEST(capture.updated_at, version.created_at) AS ready_at,
    document.created_at AS source_date_at,
    (capture.transcript_end_offset_ms - capture.transcript_start_offset_ms) AS duration_ms,
    creator.id AS creator_id,
    creator.display_name AS creator_name,
    (EXISTS ( SELECT 1
           FROM public.room_members agent_member
          WHERE agent_member.tenant_id = capture.tenant_id
            AND agent_member.room_id = access_room.id
            AND agent_member.actor_id = subject.agent_actor_id
            AND NOT EXISTS (
                SELECT 1
                FROM public.room_member_states agent_departed
                WHERE agent_departed.room_id = agent_member.room_id
                  AND agent_departed.actor_id = agent_member.actor_id
                  AND agent_departed.participation_epoch_id = agent_member.membership_epoch_id
                  AND agent_departed.left_at IS NOT NULL
            ))) AS agent_is_member,
    true AS human_is_member,
    capture.requested_transcript_start_offset_ms AS recording_start_offset_ms,
        CASE
            WHEN capture.created_by_actor_id = subject.represented_human_actor_id THEN (
                SELECT json_agg(
                    json_build_object(
                        'kind', question.kind,
                        'task_sent', question.sent_message_id IS NOT NULL,
                        'question', question.question,
                        'answer', question.answer,
                        'answered', question.answered,
                        'cutoff_offset_ms', question.cutoff_offset_ms
                    )
                    ORDER BY question.created_at, question.id
                ) AS json_agg
                FROM public.voice_capture_questions question
                WHERE question.capture_session_id = capture.id
            )
            ELSE NULL::json
        END AS private_questions,
        CASE
            WHEN capture.created_by_actor_id = subject.represented_human_actor_id THEN (
                SELECT max(question.created_at) AS max
                FROM public.voice_capture_questions question
                WHERE question.capture_session_id = capture.id
            )
            ELSE NULL::timestamp with time zone
        END AS private_changed_at,
        CASE
            WHEN capture.quick_notes_state = 'ready'::text THEN NULLIF(btrim(capture.quick_notes ->> 'title'::text), ''::text)
            ELSE NULL::text
        END AS title
   FROM memory_source.another_me_subjects subject
     JOIN public.capture_sessions capture
       ON capture.tenant_id = subject.tenant_id
      AND capture.status = 'finalized'::text
      AND capture.hidden_at IS NULL
      AND capture.transcript_start_offset_ms IS NOT NULL
      AND capture.transcript_end_offset_ms IS NOT NULL
     JOIN public.rooms room
       ON room.id = capture.room_id
      AND room.tenant_id = capture.tenant_id
      AND room.deleted_at IS NULL
      AND room.deletion_started_at IS NULL
      AND (NOT room.memory_excluded)
      AND (room.side_chat_kind <> 'btw'::text OR room.owner_human_actor_id = subject.represented_human_actor_id)
     JOIN public.rooms access_room
       ON access_room.id = COALESCE(room.parent_room_id, room.id)
      AND access_room.tenant_id = room.tenant_id
      AND access_room.parent_room_id IS NULL
      AND access_room.deleted_at IS NULL
      AND access_room.deletion_started_at IS NULL
      AND (NOT access_room.memory_excluded)
      AND (access_room.side_chat_kind <> 'btw'::text OR access_room.owner_human_actor_id = subject.represented_human_actor_id)
     JOIN public.actors creator
       ON creator.id = capture.created_by_actor_id
      AND creator.tenant_id = capture.tenant_id
     JOIN public.document_versions version
       ON version.id = capture.transcript_document_version_id
      AND version.document_id = capture.transcript_document_id
      AND version.tenant_id = capture.tenant_id
      AND version.representation_format = ANY (ARRAY['markdown'::text, 'plain_text'::text])
     JOIN public.documents document
       ON document.id = version.document_id
      AND document.tenant_id = version.tenant_id
      AND document.status = 'active'::text
  WHERE NOT EXISTS (
        SELECT 1
        FROM public.enterprise_memberships em
        WHERE em.tenant_id = subject.tenant_id
          AND em.actor_id = subject.represented_human_actor_id
          AND em.status <> 'active'::text
    )
    AND NOT EXISTS (
        SELECT 1
        FROM public.enterprise_memberships em
        WHERE em.tenant_id = subject.tenant_id
          AND subject.represented_human_account_id IS NOT NULL
          AND em.account_id = subject.represented_human_account_id
          AND em.status <> 'active'::text
    )
    AND (
        (
            capture.created_by_actor_id = subject.represented_human_actor_id
            AND (
                access_room.direct_human_actor_id = subject.represented_human_actor_id
                OR access_room.channel_human_actor_id = subject.represented_human_actor_id
                OR (
                    access_room.side_chat_kind = 'btw'::text
                    AND access_room.owner_human_actor_id = subject.represented_human_actor_id
                )
            )
            AND NOT EXISTS (
                SELECT 1
                FROM public.room_member_states departed_personal
                WHERE departed_personal.room_id = access_room.id
                  AND departed_personal.actor_id = subject.represented_human_actor_id
                  AND departed_personal.left_at IS NOT NULL
                  AND NOT EXISTS (
                      SELECT 1
                      FROM public.room_members active_personal
                      WHERE active_personal.tenant_id = capture.tenant_id
                        AND active_personal.room_id = access_room.id
                        AND active_personal.actor_id = subject.represented_human_actor_id
                        AND active_personal.membership_epoch_id <> departed_personal.participation_epoch_id
                  )
            )
        )
        OR EXISTS (
            SELECT 1
            FROM public.room_members membership
            LEFT JOIN public.room_membership_event_floors parent_floor
              ON parent_floor.membership_epoch_id = membership.membership_epoch_id
             AND parent_floor.room_id = access_room.id
            LEFT JOIN public.room_membership_event_floors room_floor
              ON room_floor.membership_epoch_id = membership.membership_epoch_id
             AND room_floor.room_id = room.id
            WHERE membership.tenant_id = capture.tenant_id
              AND membership.room_id = access_room.id
              AND membership.actor_id = subject.represented_human_actor_id
              AND NOT EXISTS (
                  SELECT 1
                  FROM public.room_member_states departed
                  WHERE departed.room_id = membership.room_id
                    AND departed.actor_id = membership.actor_id
                    AND departed.participation_epoch_id = membership.membership_epoch_id
                    AND departed.left_at IS NOT NULL
              )
              AND (
                  (
                      COALESCE(parent_floor.floor_room_seq, 0::bigint) = 0
                      AND COALESCE(room_floor.floor_room_seq, 0::bigint) = 0
                      AND parent_floor.updated_at IS NULL
                      AND room_floor.updated_at IS NULL
                  )
                  OR (
                      parent_floor.updated_at IS NULL
                      AND room_floor.updated_at IS NULL
                      AND NOT EXISTS (
                          SELECT 1
                          FROM public.room_member_states prior_departure
                          WHERE prior_departure.room_id = membership.room_id
                            AND prior_departure.actor_id = membership.actor_id
                            AND prior_departure.left_at IS NOT NULL
                            AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                      )
                      AND NOT EXISTS (
                          SELECT 1
                          FROM public.room_events prior_removed
                          WHERE prior_removed.room_id = membership.room_id
                            AND prior_removed.tenant_id = membership.tenant_id
                            AND prior_removed.event_type = 'room.member.removed'::text
                            AND prior_removed.resource_id = membership.actor_id
                            AND prior_removed.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                      )
                      AND NOT EXISTS (
                          SELECT 1
                          FROM public.room_events prior_left
                          WHERE prior_left.room_id = membership.room_id
                            AND prior_left.tenant_id = membership.tenant_id
                            AND prior_left.event_type = 'room.participation.changed'::text
                            AND prior_left.resource_id = membership.actor_id
                            AND prior_left.payload ->> 'status'::text = 'left'::text
                            AND prior_left.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                      )
                      AND NOT EXISTS (
                          SELECT 1
                          FROM public.room_events prior_added
                          WHERE prior_added.room_id = membership.room_id
                            AND prior_added.tenant_id = membership.tenant_id
                            AND prior_added.event_type = 'room.member.added'::text
                            AND prior_added.resource_id = membership.actor_id
                          OFFSET 1
                          LIMIT 1
                      )
                  )
                  OR (
                      CASE
                          WHEN COALESCE(room_floor.floor_room_seq, 0::bigint) > 0 THEN
                              COALESCE(
                                  (
                                      SELECT cap_ev.room_seq > COALESCE(room_floor.floor_room_seq, 0::bigint)
                                      FROM public.room_events cap_ev
                                      WHERE cap_ev.room_id = capture.room_id
                                        AND cap_ev.tenant_id = capture.tenant_id
                                        AND cap_ev.event_type = 'capture.session.changed'::text
                                        AND cap_ev.payload ->> 'status'::text = 'starting'::text
                                        AND cap_ev.resource_id = capture.id
                                      ORDER BY cap_ev.room_seq ASC
                                      LIMIT 1
                                  ),
                                  capture.created_at >= GREATEST(
                                      membership.joined_at,
                                      COALESCE(parent_floor.updated_at, membership.joined_at),
                                      COALESCE(room_floor.updated_at, membership.joined_at),
                                      COALESCE(
                                          (
                                              SELECT MAX(rejoin_ev.occurred_at)
                                              FROM public.room_events rejoin_ev
                                              WHERE rejoin_ev.room_id = membership.room_id
                                                AND rejoin_ev.tenant_id = membership.tenant_id
                                                AND rejoin_ev.resource_id = membership.actor_id
                                                AND rejoin_ev.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                                AND (
                                                    (rejoin_ev.event_type = 'room.participation.changed'::text
                                                     AND rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text))
                                                    OR rejoin_ev.event_type = 'room.member.removed'::text
                                                    OR rejoin_ev.event_type = 'room.member.added'::text
                                                )
                                          ),
                                          membership.joined_at
                                      )
                                  )
                              )
                          ELSE
                              capture.created_at >= GREATEST(
                                  membership.joined_at,
                                  COALESCE(parent_floor.updated_at, membership.joined_at),
                                  COALESCE(room_floor.updated_at, membership.joined_at),
                                  COALESCE(
                                      (
                                          SELECT MAX(rejoin_ev.occurred_at)
                                          FROM public.room_events rejoin_ev
                                          WHERE rejoin_ev.room_id = membership.room_id
                                            AND rejoin_ev.tenant_id = membership.tenant_id
                                            AND rejoin_ev.resource_id = membership.actor_id
                                            AND rejoin_ev.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                            AND (
                                                (rejoin_ev.event_type = 'room.participation.changed'::text
                                                 AND rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text))
                                                OR rejoin_ev.event_type = 'room.member.removed'::text
                                                OR rejoin_ev.event_type = 'room.member.added'::text
                                            )
                                      ),
                                      membership.joined_at
                                  )
                              )
                      END
                  )
              )
        )
    );

-- 3. Harden memory_source.subject_rooms: require active non-departed human
-- membership on live non-deleting depth-0 access_room (never lingering
-- AnotherMe alone), exclude deleting/excluded rooms and depth >= 2 grandchild
-- threads, and suppress rejoined rooms that have no post-floor messages yet.
CREATE OR REPLACE VIEW memory_source.subject_rooms AS
 SELECT subject.agent_management_id,
    subject.agent_actor_id,
    subject.represented_human_actor_id,
    room.tenant_id,
    room.id AS room_id,
    room.name AS room_name,
    room.created_by_actor_id AS room_created_by_actor_id,
    (EXISTS ( SELECT 1
           FROM public.room_members agent_member
          WHERE agent_member.tenant_id = room.tenant_id
            AND agent_member.room_id = access_room.id
            AND agent_member.actor_id = subject.agent_actor_id
            AND NOT EXISTS (
                SELECT 1
                FROM public.room_member_states agent_dep
                WHERE agent_dep.room_id = agent_member.room_id
                  AND agent_dep.actor_id = agent_member.actor_id
                  AND agent_dep.participation_epoch_id = agent_member.membership_epoch_id
                  AND agent_dep.left_at IS NOT NULL
            ))) AS agent_is_member,
    true AS represented_human_is_member
   FROM memory_source.another_me_subjects subject
     JOIN public.room_members membership
       ON membership.tenant_id = subject.tenant_id
      AND membership.actor_id = subject.represented_human_actor_id
     JOIN public.rooms access_room
       ON access_room.id = membership.room_id
      AND access_room.tenant_id = membership.tenant_id
      AND access_room.parent_room_id IS NULL
      AND access_room.deleted_at IS NULL
      AND access_room.deletion_started_at IS NULL
      AND (NOT access_room.memory_excluded)
      AND (access_room.side_chat_kind <> 'btw'::text OR access_room.owner_human_actor_id = subject.represented_human_actor_id)
     JOIN public.rooms room
       ON (room.id = access_room.id OR room.parent_room_id = access_room.id)
      AND room.tenant_id = access_room.tenant_id
      AND room.deleted_at IS NULL
      AND room.deletion_started_at IS NULL
      AND (NOT room.memory_excluded)
      AND (room.side_chat_kind <> 'btw'::text OR room.owner_human_actor_id = subject.represented_human_actor_id)
     LEFT JOIN public.room_membership_event_floors parent_floor
       ON parent_floor.membership_epoch_id = membership.membership_epoch_id
      AND parent_floor.room_id = access_room.id
     LEFT JOIN public.room_membership_event_floors room_floor
       ON room_floor.membership_epoch_id = membership.membership_epoch_id
      AND room_floor.room_id = room.id
  WHERE NOT EXISTS (
        SELECT 1
        FROM public.room_member_states departed
        WHERE departed.room_id = membership.room_id
          AND departed.actor_id = membership.actor_id
          AND departed.participation_epoch_id = membership.membership_epoch_id
          AND departed.left_at IS NOT NULL
    )
    AND (
        (
            COALESCE(parent_floor.floor_room_seq, 0::bigint) = 0
            AND COALESCE(room_floor.floor_room_seq, 0::bigint) = 0
            AND parent_floor.updated_at IS NULL
            AND room_floor.updated_at IS NULL
        )
        OR (
            parent_floor.updated_at IS NULL
            AND room_floor.updated_at IS NULL
            AND NOT EXISTS (
                SELECT 1
                FROM public.room_member_states prior_departure
                WHERE prior_departure.room_id = membership.room_id
                  AND prior_departure.actor_id = membership.actor_id
                  AND prior_departure.left_at IS NOT NULL
                  AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
            )
            AND NOT EXISTS (
                SELECT 1
                FROM public.room_events prior_removed
                WHERE prior_removed.room_id = membership.room_id
                  AND prior_removed.tenant_id = membership.tenant_id
                  AND prior_removed.event_type = 'room.member.removed'::text
                  AND prior_removed.resource_id = membership.actor_id
                  AND prior_removed.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
            )
            AND NOT EXISTS (
                SELECT 1
                FROM public.room_events prior_left
                WHERE prior_left.room_id = membership.room_id
                  AND prior_left.tenant_id = membership.tenant_id
                  AND prior_left.event_type = 'room.participation.changed'::text
                  AND prior_left.resource_id = membership.actor_id
                  AND prior_left.payload ->> 'status'::text = 'left'::text
                  AND prior_left.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
            )
            AND NOT EXISTS (
                SELECT 1
                FROM public.room_events prior_added
                WHERE prior_added.room_id = membership.room_id
                  AND prior_added.tenant_id = membership.tenant_id
                  AND prior_added.event_type = 'room.member.added'::text
                  AND prior_added.resource_id = membership.actor_id
                OFFSET 1
                LIMIT 1
            )
        )
        OR EXISTS (
            SELECT 1
            FROM public.messages msg
            WHERE msg.room_id = room.id
              AND msg.tenant_id = room.tenant_id
              AND msg.message_kind = 'conversation'::text
              AND (
                  CASE
                      WHEN COALESCE(room_floor.floor_room_seq, 0::bigint) > 0 AND msg.room_seq IS NOT NULL THEN
                          msg.room_seq > COALESCE(room_floor.floor_room_seq, 0::bigint)
                      WHEN COALESCE(room_floor.floor_room_seq, 0::bigint) > 0 THEN
                          COALESCE(
                              (
                                  SELECT msg_ev.room_seq > COALESCE(room_floor.floor_room_seq, 0::bigint)
                                  FROM public.room_events msg_ev
                                  WHERE msg_ev.room_id = msg.room_id
                                    AND msg_ev.tenant_id = msg.tenant_id
                                    AND msg_ev.event_type = 'message.created'::text
                                    AND msg_ev.resource_id = msg.id
                                  ORDER BY msg_ev.room_seq ASC
                                  LIMIT 1
                              ),
                              msg.created_at >= GREATEST(
                                        membership.joined_at,
                                        COALESCE(parent_floor.updated_at, membership.joined_at),
                                        COALESCE(room_floor.updated_at, membership.joined_at),
                                        COALESCE(
                                            (
                                                SELECT MAX(rejoin_ev.occurred_at)
                                                FROM public.room_events rejoin_ev
                                                WHERE rejoin_ev.room_id = membership.room_id
                                                  AND rejoin_ev.tenant_id = membership.tenant_id
                                                  AND rejoin_ev.resource_id = membership.actor_id
                                                  AND rejoin_ev.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                                  AND (
                                                      (rejoin_ev.event_type = 'room.participation.changed'::text
                                                       AND rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text))
                                                      OR rejoin_ev.event_type = 'room.member.removed'::text
                                                      OR rejoin_ev.event_type = 'room.member.added'::text
                                                  )
                                            ),
                                            membership.joined_at
                                        )
                                    )
                          )
                      ELSE
                          msg.created_at >= GREATEST(
                                    membership.joined_at,
                                    COALESCE(parent_floor.updated_at, membership.joined_at),
                                    COALESCE(room_floor.updated_at, membership.joined_at),
                                    COALESCE(
                                        (
                                            SELECT MAX(rejoin_ev.occurred_at)
                                            FROM public.room_events rejoin_ev
                                            WHERE rejoin_ev.room_id = membership.room_id
                                              AND rejoin_ev.tenant_id = membership.tenant_id
                                              AND rejoin_ev.resource_id = membership.actor_id
                                              AND rejoin_ev.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                              AND (
                                                  (rejoin_ev.event_type = 'room.participation.changed'::text
                                                   AND rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text))
                                                  OR rejoin_ev.event_type = 'room.member.removed'::text
                                                  OR rejoin_ev.event_type = 'room.member.added'::text
                                              )
                                        ),
                                        membership.joined_at
                                    )
                                )
                  END
              )
        )
    );

-- 4. Add per-subject memory_source.subject_conversation_messages so shared
-- rooms with both non-rejoined (Alice) and rejoined (Bob) AnotherMe subjects
-- isolate gap messages strictly per subject.
CREATE OR REPLACE VIEW memory_source.subject_conversation_messages AS
 SELECT subject.agent_management_id,
    subject.agent_actor_id,
    subject.represented_human_actor_id,
    message.id,
    message.tenant_id,
    message.room_id,
    message.author_actor_id,
    author.display_name AS author_display_name,
    author.kind AS author_kind,
    message.message_kind,
    message.body,
    message.created_at
   FROM memory_source.another_me_subjects subject
     JOIN public.room_members membership
       ON membership.tenant_id = subject.tenant_id
      AND membership.actor_id = subject.represented_human_actor_id
     JOIN public.rooms access_room
       ON access_room.id = membership.room_id
      AND access_room.tenant_id = membership.tenant_id
      AND access_room.parent_room_id IS NULL
      AND access_room.deleted_at IS NULL
      AND access_room.deletion_started_at IS NULL
      AND (NOT access_room.memory_excluded)
      AND (access_room.side_chat_kind <> 'btw'::text OR access_room.owner_human_actor_id = subject.represented_human_actor_id)
     JOIN public.rooms room
       ON (room.id = access_room.id OR room.parent_room_id = access_room.id)
      AND room.tenant_id = access_room.tenant_id
      AND room.deleted_at IS NULL
      AND room.deletion_started_at IS NULL
      AND (NOT room.memory_excluded)
      AND (room.side_chat_kind <> 'btw'::text OR room.owner_human_actor_id = subject.represented_human_actor_id)
     JOIN public.messages message
       ON message.room_id = room.id
      AND message.tenant_id = room.tenant_id
      AND message.message_kind = 'conversation'::text
     JOIN public.actors author
       ON author.id = message.author_actor_id
      AND author.tenant_id = message.tenant_id
     LEFT JOIN public.room_membership_event_floors parent_floor
       ON parent_floor.membership_epoch_id = membership.membership_epoch_id
      AND parent_floor.room_id = access_room.id
     LEFT JOIN public.room_membership_event_floors room_floor
       ON room_floor.membership_epoch_id = membership.membership_epoch_id
      AND room_floor.room_id = room.id
  WHERE NOT EXISTS (
        SELECT 1
        FROM public.room_member_states departed
        WHERE departed.room_id = membership.room_id
          AND departed.actor_id = membership.actor_id
          AND departed.participation_epoch_id = membership.membership_epoch_id
          AND departed.left_at IS NOT NULL
    )
    AND (
        (
            COALESCE(parent_floor.floor_room_seq, 0::bigint) = 0
            AND COALESCE(room_floor.floor_room_seq, 0::bigint) = 0
            AND parent_floor.updated_at IS NULL
            AND room_floor.updated_at IS NULL
        )
        OR (
            parent_floor.updated_at IS NULL
            AND room_floor.updated_at IS NULL
            AND NOT EXISTS (
                SELECT 1
                FROM public.room_member_states prior_departure
                WHERE prior_departure.room_id = membership.room_id
                  AND prior_departure.actor_id = membership.actor_id
                  AND prior_departure.left_at IS NOT NULL
                  AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
            )
            AND NOT EXISTS (
                SELECT 1
                FROM public.room_events prior_removed
                WHERE prior_removed.room_id = membership.room_id
                  AND prior_removed.tenant_id = membership.tenant_id
                  AND prior_removed.event_type = 'room.member.removed'::text
                  AND prior_removed.resource_id = membership.actor_id
                  AND prior_removed.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
            )
            AND NOT EXISTS (
                SELECT 1
                FROM public.room_events prior_left
                WHERE prior_left.room_id = membership.room_id
                  AND prior_left.tenant_id = membership.tenant_id
                  AND prior_left.event_type = 'room.participation.changed'::text
                  AND prior_left.resource_id = membership.actor_id
                  AND prior_left.payload ->> 'status'::text = 'left'::text
                  AND prior_left.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
            )
            AND NOT EXISTS (
                SELECT 1
                FROM public.room_events prior_added
                WHERE prior_added.room_id = membership.room_id
                  AND prior_added.tenant_id = membership.tenant_id
                  AND prior_added.event_type = 'room.member.added'::text
                  AND prior_added.resource_id = membership.actor_id
                OFFSET 1
                LIMIT 1
            )
        )
        OR (
            CASE
                WHEN COALESCE(room_floor.floor_room_seq, 0::bigint) > 0 AND message.room_seq IS NOT NULL THEN
                    message.room_seq > COALESCE(room_floor.floor_room_seq, 0::bigint)
                WHEN COALESCE(room_floor.floor_room_seq, 0::bigint) > 0 THEN
                    COALESCE(
                        (
                            SELECT msg_ev.room_seq > COALESCE(room_floor.floor_room_seq, 0::bigint)
                            FROM public.room_events msg_ev
                            WHERE msg_ev.room_id = message.room_id
                              AND msg_ev.tenant_id = message.tenant_id
                              AND msg_ev.event_type = 'message.created'::text
                              AND msg_ev.resource_id = message.id
                            ORDER BY msg_ev.room_seq ASC
                            LIMIT 1
                        ),
                        message.created_at >= GREATEST(
                        membership.joined_at,
                        COALESCE(parent_floor.updated_at, membership.joined_at),
                        COALESCE(room_floor.updated_at, membership.joined_at),
                        COALESCE(
                            (
                                SELECT MAX(rejoin_ev.occurred_at)
                                FROM public.room_events rejoin_ev
                                WHERE rejoin_ev.room_id = membership.room_id
                                  AND rejoin_ev.tenant_id = membership.tenant_id
                                  AND rejoin_ev.resource_id = membership.actor_id
                                  AND rejoin_ev.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                  AND (
                                      (rejoin_ev.event_type = 'room.participation.changed'::text
                                       AND rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text))
                                      OR rejoin_ev.event_type = 'room.member.removed'::text
                                      OR rejoin_ev.event_type = 'room.member.added'::text
                                  )
                            ),
                            membership.joined_at
                        )
                    )
                    )
                ELSE
                    message.created_at >= GREATEST(
                    membership.joined_at,
                    COALESCE(parent_floor.updated_at, membership.joined_at),
                    COALESCE(room_floor.updated_at, membership.joined_at),
                    COALESCE(
                        (
                            SELECT MAX(rejoin_ev.occurred_at)
                            FROM public.room_events rejoin_ev
                            WHERE rejoin_ev.room_id = membership.room_id
                              AND rejoin_ev.tenant_id = membership.tenant_id
                              AND rejoin_ev.resource_id = membership.actor_id
                              AND rejoin_ev.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                              AND (
                                  (rejoin_ev.event_type = 'room.participation.changed'::text
                                   AND rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text))
                                  OR rejoin_ev.event_type = 'room.member.removed'::text
                                  OR rejoin_ev.event_type = 'room.member.added'::text
                              )
                        ),
                        membership.joined_at
                    )
                )
            END
        )
    );

-- 5. Harden memory_source.conversation_messages (preserving exact 9 columns):
-- exclude deleted/deleting rooms & root ancestors, depth >= 2 grandchild
-- threads, memory_excluded rooms, and messages with no active non-suspended,
-- non-departed human member whose rejoin floor permits the message.
CREATE OR REPLACE VIEW memory_source.conversation_messages AS
 SELECT message.id,
    message.tenant_id,
    message.room_id,
    message.author_actor_id,
    author.display_name AS author_display_name,
    author.kind AS author_kind,
    message.message_kind,
    message.body,
    message.created_at
   FROM public.messages message
     JOIN public.actors author
       ON author.id = message.author_actor_id
      AND author.tenant_id = message.tenant_id
     JOIN public.rooms room
       ON room.id = message.room_id
      AND room.tenant_id = message.tenant_id
      AND room.deleted_at IS NULL
      AND room.deletion_started_at IS NULL
      AND (NOT room.memory_excluded)
     JOIN public.rooms access_room
       ON access_room.id = COALESCE(room.parent_room_id, room.id)
      AND access_room.tenant_id = room.tenant_id
      AND access_room.parent_room_id IS NULL
      AND access_room.deleted_at IS NULL
      AND access_room.deletion_started_at IS NULL
      AND (NOT access_room.memory_excluded)
  WHERE message.message_kind = 'conversation'::text
    AND EXISTS (
        SELECT 1
        FROM public.room_members membership
        JOIN public.actors human_actor
          ON human_actor.id = membership.actor_id
         AND human_actor.tenant_id = membership.tenant_id
         AND human_actor.kind = 'human'::text
        LEFT JOIN public.room_membership_event_floors parent_floor
          ON parent_floor.membership_epoch_id = membership.membership_epoch_id
         AND parent_floor.room_id = access_room.id
        LEFT JOIN public.room_membership_event_floors room_floor
          ON room_floor.membership_epoch_id = membership.membership_epoch_id
         AND room_floor.room_id = room.id
        WHERE membership.tenant_id = room.tenant_id
          AND membership.room_id = access_room.id
          AND (room.side_chat_kind <> 'btw'::text OR room.owner_human_actor_id = human_actor.id)
          AND (access_room.side_chat_kind <> 'btw'::text OR access_room.owner_human_actor_id = human_actor.id)
          AND NOT EXISTS (
              SELECT 1
              FROM public.enterprise_memberships em
              WHERE em.tenant_id = human_actor.tenant_id
                AND em.actor_id = human_actor.id
                AND em.status <> 'active'::text
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.enterprise_memberships em
              WHERE em.tenant_id = human_actor.tenant_id
                AND human_actor.account_id IS NOT NULL
                AND em.account_id = human_actor.account_id
                AND em.status <> 'active'::text
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.room_member_states departed
              WHERE departed.room_id = membership.room_id
                AND departed.actor_id = membership.actor_id
                AND departed.participation_epoch_id = membership.membership_epoch_id
                AND departed.left_at IS NOT NULL
          )
          AND (
              (
                  COALESCE(parent_floor.floor_room_seq, 0::bigint) = 0
                  AND COALESCE(room_floor.floor_room_seq, 0::bigint) = 0
                  AND parent_floor.updated_at IS NULL
                  AND room_floor.updated_at IS NULL
              )
              OR (
                  parent_floor.updated_at IS NULL
                  AND room_floor.updated_at IS NULL
                  AND NOT EXISTS (
                      SELECT 1
                      FROM public.room_member_states prior_departure
                      WHERE prior_departure.room_id = membership.room_id
                        AND prior_departure.actor_id = membership.actor_id
                        AND prior_departure.left_at IS NOT NULL
                        AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                  )
                  AND NOT EXISTS (
                      SELECT 1
                      FROM public.room_events prior_removed
                      WHERE prior_removed.room_id = membership.room_id
                        AND prior_removed.tenant_id = membership.tenant_id
                        AND prior_removed.event_type = 'room.member.removed'::text
                        AND prior_removed.resource_id = membership.actor_id
                        AND prior_removed.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                  )
                  AND NOT EXISTS (
                      SELECT 1
                      FROM public.room_events prior_left
                      WHERE prior_left.room_id = membership.room_id
                        AND prior_left.tenant_id = membership.tenant_id
                        AND prior_left.event_type = 'room.participation.changed'::text
                        AND prior_left.resource_id = membership.actor_id
                        AND prior_left.payload ->> 'status'::text = 'left'::text
                        AND prior_left.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                  )
                  AND NOT EXISTS (
                      SELECT 1
                      FROM public.room_events prior_added
                      WHERE prior_added.room_id = membership.room_id
                        AND prior_added.tenant_id = membership.tenant_id
                        AND prior_added.event_type = 'room.member.added'::text
                        AND prior_added.resource_id = membership.actor_id
                      OFFSET 1
                      LIMIT 1
                  )
              )
              OR (
                  CASE
                      WHEN COALESCE(room_floor.floor_room_seq, 0::bigint) > 0 AND message.room_seq IS NOT NULL THEN
                          message.room_seq > COALESCE(room_floor.floor_room_seq, 0::bigint)
                      WHEN COALESCE(room_floor.floor_room_seq, 0::bigint) > 0 THEN
                          COALESCE(
                              (
                                  SELECT msg_ev.room_seq > COALESCE(room_floor.floor_room_seq, 0::bigint)
                                  FROM public.room_events msg_ev
                                  WHERE msg_ev.room_id = message.room_id
                                    AND msg_ev.tenant_id = message.tenant_id
                                    AND msg_ev.event_type = 'message.created'::text
                                    AND msg_ev.resource_id = message.id
                                  ORDER BY msg_ev.room_seq ASC
                                  LIMIT 1
                              ),
                              message.created_at >= GREATEST(
                                    membership.joined_at,
                                    COALESCE(parent_floor.updated_at, membership.joined_at),
                                    COALESCE(room_floor.updated_at, membership.joined_at),
                                    COALESCE(
                                        (
                                            SELECT MAX(rejoin_ev.occurred_at)
                                            FROM public.room_events rejoin_ev
                                            WHERE rejoin_ev.room_id = membership.room_id
                                              AND rejoin_ev.tenant_id = membership.tenant_id
                                              AND rejoin_ev.resource_id = membership.actor_id
                                              AND rejoin_ev.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                              AND (
                                                  (rejoin_ev.event_type = 'room.participation.changed'::text
                                                   AND rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text))
                                                  OR rejoin_ev.event_type = 'room.member.removed'::text
                                                  OR rejoin_ev.event_type = 'room.member.added'::text
                                              )
                                        ),
                                        membership.joined_at
                                    )
                                )
                          )
                      ELSE
                          message.created_at >= GREATEST(
                                membership.joined_at,
                                COALESCE(parent_floor.updated_at, membership.joined_at),
                                COALESCE(room_floor.updated_at, membership.joined_at),
                                COALESCE(
                                    (
                                        SELECT MAX(rejoin_ev.occurred_at)
                                        FROM public.room_events rejoin_ev
                                        WHERE rejoin_ev.room_id = membership.room_id
                                          AND rejoin_ev.tenant_id = membership.tenant_id
                                          AND rejoin_ev.resource_id = membership.actor_id
                                          AND rejoin_ev.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                          AND (
                                              (rejoin_ev.event_type = 'room.participation.changed'::text
                                               AND rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text))
                                              OR rejoin_ev.event_type = 'room.member.removed'::text
                                              OR rejoin_ev.event_type = 'room.member.added'::text
                                          )
                                    ),
                                    membership.joined_at
                                )
                            )
                  END
              )
          )
    );

-- 6. Upgrade public.resolve_human_document_access_v2 (preserving 100% of 01061
-- + adding effective rejoin timestamp floor fallback for voluntary rejoins).
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.resolve_human_document_access_v2(p_account_id text, p_document_id text)
RETURNS TABLE(
    tenant_id text,
    actor_id text,
    actor_kind text,
    actor_display_name text,
    can_read boolean,
    can_write boolean,
    can_manage boolean,
    can_comment boolean,
    content_role text,
    access_sources jsonb
)
    LANGUAGE sql STABLE
    AS $$
WITH target_doc AS MATERIALIZED (
    SELECT document.id,
           document.tenant_id,
           document.owner_actor_id,
           document.owner_actor_kind,
           document.created_at,
           document.updated_at,
           principal.id AS actor_id,
           principal.kind AS actor_kind,
           principal.display_name AS actor_display_name,
           principal.account_id AS actor_account_id
    FROM documents document
    JOIN public.actors principal
      ON principal.account_id = p_account_id
     AND principal.kind = 'human'
     AND principal.tenant_id = document.tenant_id
     AND NOT EXISTS (
         SELECT 1
         FROM public.enterprise_memberships em
         WHERE em.tenant_id = principal.tenant_id
           AND em.actor_id = principal.id
           AND em.status <> 'active'
     )
     AND NOT EXISTS (
         SELECT 1
         FROM public.enterprise_memberships em
         WHERE em.tenant_id = principal.tenant_id
           AND principal.account_id IS NOT NULL
           AND em.account_id = principal.account_id
           AND em.status <> 'active'
     )
    WHERE document.id = p_document_id
      AND document.status = 'active'
), canceled_inbox_candidates AS MATERIALIZED (
    SELECT DISTINCT ari.source_message_id AS message_id
    FROM public.agent_runtime_inputs ari
    WHERE EXISTS (SELECT 1 FROM target_doc)
      AND ari.source_kind = 'inbox'
      AND ari.source_message_id IS NOT NULL
      AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
), withdrawn_message_ids AS MATERIALIZED (
    SELECT c.message_id
    FROM canceled_inbox_candidates c
    LEFT JOIN public.agent_runtime_inputs rem
      ON rem.source_kind = 'inbox'
     AND rem.source_message_id = c.message_id
     AND (rem.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
    WHERE rem.source_message_id IS NULL
), withdrawn_candidate_bindings AS MATERIALIZED (
    SELECT DISTINCT ON (b.id)
           b.id AS binding_id,
           b.tenant_id,
           b.room_id,
           b.document_id,
           b.role,
           b.access_epoch,
           b.updated_at AS binding_updated_at,
           td.owner_actor_kind,
           m.id AS message_id,
           m.created_at AS message_created_at
    FROM target_doc td
    JOIN withdrawn_message_ids wmi ON true
    JOIN public.messages m
      ON m.id = wmi.message_id
     AND m.tenant_id = td.tenant_id
     AND ((m.attachments <> '[]'::jsonb AND m.attachments @> jsonb_build_array(jsonb_build_object('document_id', td.id)))
          OR m.segments @> jsonb_build_array(jsonb_build_object('document_id', td.id)))
    JOIN public.rooms mr
      ON mr.id = m.room_id
     AND mr.tenant_id = m.tenant_id
    JOIN public.document_context_bindings b
      ON b.tenant_id = td.tenant_id
     AND b.document_id = td.id
     AND b.binding_kind = 'room'
     AND b.status = 'active'
     AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
    ORDER BY b.id, m.created_at ASC, m.id ASC
), withdrawn_upload_bindings AS MATERIALIZED (
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.rooms upload_room
      ON upload_room.tenant_id = wcb.tenant_id
     AND (upload_room.id = wcb.room_id OR upload_room.parent_room_id = wcb.room_id)
    JOIN public.room_events upload_evt
      ON upload_evt.tenant_id = wcb.tenant_id
     AND upload_evt.room_id = upload_room.id
     AND upload_evt.event_type = 'document.created'
     AND upload_evt.resource_id = wcb.document_id
), kept_withdrawn_bindings AS MATERIALIZED (
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.rooms sr
      ON sr.tenant_id = wcb.tenant_id
     AND (sr.id = wcb.room_id OR sr.parent_room_id = wcb.room_id)
    JOIN public.messages vm
      ON vm.tenant_id = wcb.tenant_id
     AND vm.room_id = sr.id
     AND vm.id <> wcb.message_id
     AND ((vm.attachments <> '[]'::jsonb AND vm.attachments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
          OR vm.segments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
    LEFT JOIN withdrawn_message_ids vm_w ON vm_w.message_id = vm.id
    WHERE vm_w.message_id IS NULL
    UNION
    SELECT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    WHERE wcb.role = 'viewer'
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.document_events de
      ON de.tenant_id = wcb.tenant_id
     AND de.document_id = wcb.document_id
     AND de.event_type = 'document.binding_updated'
     AND de.resource_kind = 'binding_context'
     AND de.resource_id LIKE ('room_standalone:' || wcb.room_id || '|%')
    LEFT JOIN public.document_events rev
      ON rev.tenant_id = de.tenant_id
     AND rev.document_id = de.document_id
     AND rev.sequence > de.sequence
     AND (rev.event_type = 'document.trashed'
          OR (rev.event_type = 'document.binding_updated'
              AND rev.resource_kind = 'binding_context'
              AND rev.resource_id LIKE ('room_removed:' || wcb.room_id || '|%')))
    WHERE rev.id IS NULL
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.document_events de
      ON de.tenant_id = wcb.tenant_id
     AND de.document_id = wcb.document_id
     AND de.event_type = 'document.created'
     AND de.occurred_at < wcb.message_created_at
    LEFT JOIN withdrawn_upload_bindings wub ON wub.binding_id = wcb.binding_id
    LEFT JOIN public.document_events msg_bind
      ON msg_bind.tenant_id = wcb.tenant_id
     AND msg_bind.document_id = wcb.document_id
     AND msg_bind.event_type = 'document.binding_updated'
     AND msg_bind.resource_kind = 'binding_context'
     AND msg_bind.resource_id LIKE ('room_message_attachment:' || wcb.room_id || '|%')
    LEFT JOIN public.document_events trashed_evt
      ON trashed_evt.tenant_id = wcb.tenant_id
     AND trashed_evt.document_id = wcb.document_id
     AND trashed_evt.event_type = 'document.trashed'
    WHERE (wcb.role = 'editor' OR wcb.owner_actor_kind = 'agent')
      AND wcb.access_epoch = 1
      AND wcb.binding_updated_at < wcb.message_created_at
      AND wub.binding_id IS NULL
      AND msg_bind.id IS NULL
      AND trashed_evt.id IS NULL
), suppressed_room_bindings AS MATERIALIZED (
    SELECT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    LEFT JOIN kept_withdrawn_bindings kb ON kb.binding_id = wcb.binding_id
    WHERE kb.binding_id IS NULL
)
SELECT document.tenant_id,
       document.actor_id,
       document.actor_kind,
       document.actor_display_name,
       true,
       NOT target.read_only AND effective.role IN ('owner', 'manager', 'editor'),
       NOT target.read_only AND effective.role IN ('owner', 'manager'),
       true,
       CASE WHEN target.read_only THEN 'viewer' ELSE effective.role END,
       CASE WHEN document.owner_actor_id = document.actor_id THEN jsonb_build_array(jsonb_build_object(
         'schema_version', 2, 'source_id', 'owner:' || document.id,
         'source_version', 1, 'source_kind', 'owner', 'status', 'active', 'role', 'owner',
         'grantor_actor_id', document.owner_actor_id,
         'target', jsonb_build_object('kind', 'human', 'id', document.actor_id),
         'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
         'created_at', document.created_at, 'updated_at', document.updated_at))
       ELSE '[]'::jsonb END
FROM target_doc document
CROSS JOIN LATERAL (
    SELECT GREATEST(
        CASE WHEN document.owner_actor_id = document.actor_id THEN 4 ELSE 0 END,
        CASE WHEN document.owner_actor_kind = 'agent' AND EXISTS (
            SELECT 1 FROM public.agent_registrations reg
            WHERE reg.actor_id = document.owner_actor_id
              AND reg.tenant_id = document.tenant_id
              AND COALESCE(
                  reg.user_artifact_owner_actor_id,
                  reg.represented_human_actor_id,
                  reg.created_by_actor_id
              ) = document.actor_id
        ) THEN 4 ELSE 0 END,
        COALESCE((
            SELECT MAX(CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM public.document_direct_collaborators collab
            WHERE collab.document_id = document.id
              AND collab.tenant_id = document.tenant_id
              AND collab.target_actor_id = document.actor_id
              AND collab.status = 'active'
        ), 0),
        COALESCE((
            SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM public.document_context_bindings binding
            LEFT JOIN suppressed_room_bindings srb ON srb.binding_id = binding.id
            JOIN public.rooms room
              ON room.id = binding.room_id
             AND room.tenant_id = binding.tenant_id
             AND room.deleted_at IS NULL
             AND room.deletion_started_at IS NULL
             AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = document.actor_id)
            JOIN public.rooms access_room
              ON access_room.id = COALESCE(room.parent_room_id, room.id)
             AND access_room.tenant_id = binding.tenant_id
             AND access_room.parent_room_id IS NULL
             AND access_room.deleted_at IS NULL
             AND access_room.deletion_started_at IS NULL
             AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = document.actor_id)
            JOIN public.active_room_members member
              ON member.room_id = access_room.id
             AND member.tenant_id = binding.tenant_id
             AND member.actor_id = document.actor_id
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'room'
              AND srb.binding_id IS NULL
              AND public.room_actor_participating(access_room.id, document.actor_id)
        ), 0),
        COALESCE((
            SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM public.document_context_bindings binding
            JOIN public.work_items item
              ON item.id = binding.work_item_id
             AND item.tenant_id = binding.tenant_id
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'task'
              AND (
                  item.created_by_actor_id = document.actor_id
                  OR EXISTS (SELECT 1 FROM public.work_item_assignments assignment
                      WHERE assignment.work_item_id = item.id
                        AND assignment.tenant_id = item.tenant_id
                        AND assignment.actor_id = document.actor_id)
                  OR EXISTS (SELECT 1 FROM public.work_item_description_references reference
                      WHERE reference.work_item_id = item.id
                        AND reference.tenant_id = item.tenant_id
                        AND reference.actor_id = document.actor_id)
                  OR EXISTS (SELECT 1 FROM public.work_item_comment_references reference
                      WHERE reference.work_item_id = item.id
                        AND reference.tenant_id = item.tenant_id
                        AND reference.actor_id = document.actor_id)
                  OR EXISTS (SELECT 1 FROM public.work_item_access_grants grant_row
                      WHERE grant_row.work_item_id = item.id
                        AND grant_row.tenant_id = item.tenant_id
                        AND grant_row.actor_id = document.actor_id)
              )
        ), 0),
        COALESCE((
            SELECT MAX(CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END)
            FROM public.document_context_bindings binding
            JOIN public.personal_wikis wiki
              ON wiki.id = binding.wiki_id
             AND wiki.tenant_id = binding.tenant_id
             AND wiki.deleted_at IS NULL
             AND wiki.owner_actor_id = document.actor_id
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind IN ('wiki_source', 'wiki_page')
        ), 0)
    ) AS role_rank
) granted
CROSS JOIN LATERAL (
    SELECT CASE granted.role_rank
        WHEN 4 THEN 'owner'
        WHEN 3 THEN 'manager'
        WHEN 2 THEN 'editor'
        WHEN 1 THEN 'viewer'
    END AS role
) effective
CROSS JOIN LATERAL (
    SELECT EXISTS (
        SELECT 1 FROM public.document_context_bindings page
        WHERE page.document_id = document.id
          AND page.tenant_id = document.tenant_id
          AND page.binding_kind = 'wiki_page'
    ) AS read_only
) target
WHERE granted.role_rank > 0
  AND NOT EXISTS (
      SELECT 1
      FROM (
          SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
          FROM public.capture_sessions cap
          WHERE cap.transcript_document_id = document.id
            AND cap.tenant_id = document.tenant_id
          UNION
          SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
          FROM public.capture_sessions cap
          WHERE cap.document_id = document.id
            AND cap.tenant_id = document.tenant_id
          UNION
          SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
          FROM public.capture_sessions cap
          WHERE cap.source_audio_document_id = document.id
            AND cap.tenant_id = document.tenant_id
      ) cap
      WHERE NOT (
          cap.hidden_at IS NULL
          AND NOT EXISTS (
              SELECT 1
              FROM public.enterprise_memberships em
              WHERE em.tenant_id = document.tenant_id
                AND em.actor_id = document.actor_id
                AND em.status IN ('suspended', 'offboarded')
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.enterprise_memberships em
              WHERE em.tenant_id = document.tenant_id
                AND document.actor_account_id IS NOT NULL
                AND em.account_id = document.actor_account_id
                AND em.status IN ('suspended', 'offboarded')
          )
          AND EXISTS (
              SELECT 1
              FROM public.rooms cap_room
              JOIN public.rooms cap_access_room
                ON cap_access_room.id = COALESCE(cap_room.parent_room_id, cap_room.id)
               AND cap_access_room.tenant_id = cap_room.tenant_id
               AND cap_access_room.parent_room_id IS NULL
               AND cap_access_room.deleted_at IS NULL
               AND cap_access_room.deletion_started_at IS NULL
               AND (cap_access_room.side_chat_kind <> 'btw' OR cap_access_room.owner_human_actor_id = document.actor_id)
              WHERE cap_room.id = cap.room_id
                AND cap_room.tenant_id = cap.tenant_id
                AND cap_room.deleted_at IS NULL
                AND cap_room.deletion_started_at IS NULL
                AND (cap_room.side_chat_kind <> 'btw' OR cap_room.owner_human_actor_id = document.actor_id)
                AND (
                    (
                        cap.created_by_actor_id = document.actor_id
                        AND (
                            cap_access_room.direct_human_actor_id = document.actor_id
                            OR cap_access_room.channel_human_actor_id = document.actor_id
                            OR (
                                cap_access_room.side_chat_kind = 'btw'
                                AND cap_access_room.owner_human_actor_id = document.actor_id
                            )
                        )
                        AND NOT EXISTS (
                            SELECT 1
                            FROM public.room_member_states departed_personal
                            WHERE departed_personal.room_id = cap_access_room.id
                              AND departed_personal.actor_id = document.actor_id
                              AND departed_personal.left_at IS NOT NULL
                              AND NOT EXISTS (
                                  SELECT 1
                                  FROM public.room_members active_personal
                                  WHERE active_personal.tenant_id = cap.tenant_id
                                    AND active_personal.room_id = cap_access_room.id
                                    AND active_personal.actor_id = document.actor_id
                                    AND active_personal.membership_epoch_id <> departed_personal.participation_epoch_id
                              )
                        )
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_members membership
                        LEFT JOIN public.room_membership_event_floors parent_floor
                          ON parent_floor.membership_epoch_id = membership.membership_epoch_id
                         AND parent_floor.room_id = cap_access_room.id
                        LEFT JOIN public.room_membership_event_floors room_floor
                          ON room_floor.membership_epoch_id = membership.membership_epoch_id
                         AND room_floor.room_id = cap_room.id
                        WHERE membership.tenant_id = cap.tenant_id
                          AND membership.room_id = cap_access_room.id
                          AND membership.actor_id = document.actor_id
                          AND NOT EXISTS (
                              SELECT 1
                              FROM public.room_member_states departed
                              WHERE departed.room_id = membership.room_id
                                AND departed.actor_id = membership.actor_id
                                AND departed.participation_epoch_id = membership.membership_epoch_id
                                AND departed.left_at IS NOT NULL
                          )
                          AND (
                              (
                                  COALESCE(parent_floor.floor_room_seq, 0::bigint) = 0
                                  AND COALESCE(room_floor.floor_room_seq, 0::bigint) = 0
                                  AND parent_floor.updated_at IS NULL
                                  AND room_floor.updated_at IS NULL
                              )
                              OR (
                                  parent_floor.updated_at IS NULL
                                  AND room_floor.updated_at IS NULL
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM public.room_member_states prior_departure
                                      WHERE prior_departure.room_id = membership.room_id
                                        AND prior_departure.actor_id = membership.actor_id
                                        AND prior_departure.left_at IS NOT NULL
                                        AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                                  )
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM public.room_events prior_removed
                                      WHERE prior_removed.room_id = membership.room_id
                                        AND prior_removed.tenant_id = membership.tenant_id
                                        AND prior_removed.event_type = 'room.member.removed'
                                        AND prior_removed.resource_id = membership.actor_id
                                        AND prior_removed.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                  )
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM public.room_events prior_left
                                      WHERE prior_left.room_id = membership.room_id
                                        AND prior_left.tenant_id = membership.tenant_id
                                        AND prior_left.event_type = 'room.participation.changed'
                                        AND prior_left.resource_id = membership.actor_id
                                        AND prior_left.payload ->> 'status' = 'left'
                                        AND prior_left.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                  )
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM public.room_events prior_added
                                      WHERE prior_added.room_id = membership.room_id
                                        AND prior_added.tenant_id = membership.tenant_id
                                        AND prior_added.event_type = 'room.member.added'
                                        AND prior_added.resource_id = membership.actor_id
                                      OFFSET 1
                                      LIMIT 1
                                  )
                              )
                              OR (
                                  CASE
                                      WHEN COALESCE(room_floor.floor_room_seq, 0::bigint) > 0 THEN
                                          COALESCE(
                                              (
                                                  SELECT cap_ev.room_seq > COALESCE(room_floor.floor_room_seq, 0::bigint)
                                                  FROM public.room_events cap_ev
                                                  WHERE cap_ev.room_id = cap.room_id
                                                    AND cap_ev.tenant_id = cap.tenant_id
                                                    AND cap_ev.event_type = 'capture.session.changed'
                                                    AND cap_ev.payload ->> 'status' = 'starting'
                                                    AND cap_ev.resource_id = cap.id
                                                  ORDER BY cap_ev.room_seq ASC
                                                  LIMIT 1
                                              ),
                                              cap.created_at >= GREATEST(
                                                  membership.joined_at,
                                                  COALESCE(parent_floor.updated_at, membership.joined_at),
                                                  COALESCE(room_floor.updated_at, membership.joined_at),
                                                  COALESCE(
                                                      (
                                                          SELECT MAX(rejoin_ev.occurred_at)
                                                          FROM public.room_events rejoin_ev
                                                          WHERE rejoin_ev.room_id = membership.room_id
                                                            AND rejoin_ev.tenant_id = membership.tenant_id
                                                            AND rejoin_ev.resource_id = membership.actor_id
                                                            AND rejoin_ev.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                                            AND (
                                                                (rejoin_ev.event_type = 'room.participation.changed'::text
                                                                 AND rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text))
                                                                OR rejoin_ev.event_type = 'room.member.removed'::text
                                                                OR rejoin_ev.event_type = 'room.member.added'::text
                                                            )
                                                      ),
                                                      membership.joined_at
                                                  )
                                              )
                                          )
                                      ELSE
                                          cap.created_at >= GREATEST(
                                              membership.joined_at,
                                              COALESCE(parent_floor.updated_at, membership.joined_at),
                                              COALESCE(room_floor.updated_at, membership.joined_at),
                                              COALESCE(
                                                  (
                                                      SELECT MAX(rejoin_ev.occurred_at)
                                                      FROM public.room_events rejoin_ev
                                                      WHERE rejoin_ev.room_id = membership.room_id
                                                        AND rejoin_ev.tenant_id = membership.tenant_id
                                                        AND rejoin_ev.resource_id = membership.actor_id
                                                        AND rejoin_ev.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                                        AND (
                                                            (rejoin_ev.event_type = 'room.participation.changed'::text
                                                             AND rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text))
                                                            OR rejoin_ev.event_type = 'room.member.removed'::text
                                                            OR rejoin_ev.event_type = 'room.member.added'::text
                                                        )
                                                  ),
                                                  membership.joined_at
                                              )
                                          )
                                  END
                              )
                          )
                    )
                )
          )
      )
  )
$$;
-- +goose StatementEnd

-- 7. Upgrade public.resolve_human_documents_access_v2 across all 3 branches
-- (preserving 100% of 01061 + zero-SubPlan effective rejoin timestamp fallback).
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.resolve_human_documents_access_v2(
    p_account_id text,
    p_document_ids text[] DEFAULT NULL
)
RETURNS TABLE(
    document_id text,
    tenant_id text,
    actor_id text,
    actor_kind text,
    actor_display_name text,
    can_read boolean,
    can_write boolean,
    can_manage boolean,
    can_comment boolean,
    content_role text,
    access_sources jsonb
)
    LANGUAGE plpgsql STABLE ROWS 500
    AS $$
DECLARE
    v_actor_id text;
    v_tenant_id text;
    v_actor_kind text;
    v_actor_display_name text;
    v_candidate_count integer;
    v_has_canceled_inbox boolean;
    v_has_captures boolean;
BEGIN
    IF p_account_id IS NULL OR p_account_id = '' THEN
        RETURN;
    END IF;

    IF p_document_ids IS NOT NULL THEN
        v_candidate_count := cardinality(p_document_ids);
        IF v_candidate_count = 0 THEN
            RETURN;
        END IF;
    END IF;

    SELECT actor.id, actor.tenant_id, actor.kind, actor.display_name,
           (canceled_inbox.present IS NOT NULL),
           (tenant_captures_present.present IS NOT NULL)
    INTO v_actor_id, v_tenant_id, v_actor_kind, v_actor_display_name, v_has_canceled_inbox, v_has_captures
    FROM public.actors actor
    LEFT JOIN public.enterprise_memberships em_actor
      ON em_actor.tenant_id = actor.tenant_id
     AND em_actor.actor_id = actor.id
     AND em_actor.status <> 'active'
    LEFT JOIN public.enterprise_memberships em_acct
      ON em_acct.tenant_id = actor.tenant_id
     AND em_acct.account_id = actor.account_id
     AND em_acct.status <> 'active'
    LEFT JOIN (
        SELECT true AS present
        FROM public.agent_runtime_inputs ari
        WHERE ari.source_kind = 'inbox'
          AND ari.source_message_id IS NOT NULL
          AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
        LIMIT 1
    ) canceled_inbox ON true
    LEFT JOIN LATERAL (
        SELECT true AS present
        FROM public.capture_sessions cs
        WHERE cs.tenant_id = actor.tenant_id
        LIMIT 1
    ) tenant_captures_present ON true
    WHERE actor.account_id = p_account_id
      AND actor.kind = 'human'
      AND em_actor.id IS NULL
      AND em_acct.id IS NULL
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    IF p_document_ids IS NULL THEN
        IF NOT v_has_canceled_inbox AND NOT v_has_captures THEN
            RETURN QUERY
            WITH owned_agents AS (
                SELECT reg.actor_id
                FROM public.agent_registrations reg
                WHERE reg.tenant_id = v_tenant_id
                  AND COALESCE(
                      reg.user_artifact_owner_actor_id,
                      reg.represented_human_actor_id,
                      reg.created_by_actor_id
                  ) = v_actor_id
            ),
            participating_root_rooms AS MATERIALIZED (
                SELECT access_room.id AS root_room_id
                FROM public.active_room_members member
                JOIN public.rooms access_room
                  ON access_room.id = member.room_id
                 AND access_room.tenant_id = member.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_member_states rms
                  ON rms.room_id = access_room.id
                 AND rms.actor_id = v_actor_id
                 AND rms.participation_epoch_id = member.membership_epoch_id
                 AND rms.left_at IS NOT NULL
                WHERE member.actor_id = v_actor_id
                  AND member.tenant_id = v_tenant_id
                  AND rms.room_id IS NULL
            ),
            participating_rooms AS MATERIALIZED (
                SELECT prr.root_room_id AS room_id
                FROM participating_root_rooms prr
                UNION ALL
                SELECT child.id AS room_id
                FROM participating_root_rooms prr
                JOIN public.rooms child
                  ON child.parent_room_id = prr.root_room_id
                 AND child.tenant_id = v_tenant_id
                 AND child.deleted_at IS NULL
                 AND child.deletion_started_at IS NULL
                 AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = v_actor_id)
            ),
            accessible_tasks AS (
                SELECT assignment.work_item_id
                FROM public.work_item_assignments assignment
                WHERE assignment.actor_id = v_actor_id
                  AND assignment.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_description_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_comment_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT grant_row.work_item_id
                FROM public.work_item_access_grants grant_row
                WHERE grant_row.actor_id = v_actor_id
                  AND grant_row.tenant_id = v_tenant_id
            ),
            raw_grants AS (
                SELECT d.id AS document_id, 4 AS role_rank
                FROM public.documents d
                WHERE d.tenant_id = v_tenant_id
                  AND d.owner_actor_id = v_actor_id
                  AND d.status = 'active'

                UNION ALL

                SELECT d.id AS document_id, 4 AS role_rank
                FROM owned_agents oa
                JOIN public.documents d
                  ON d.tenant_id = v_tenant_id
                 AND d.owner_actor_id = oa.actor_id
                 AND d.status = 'active'
                 AND d.owner_actor_kind = 'agent'

                UNION ALL

                SELECT collab.document_id,
                       CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_direct_collaborators collab
                WHERE collab.target_actor_id = v_actor_id
                  AND collab.tenant_id = v_tenant_id
                  AND collab.status = 'active'

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM participating_rooms pr
                JOIN public.document_context_bindings binding
                  ON binding.room_id = pr.room_id
                 AND binding.tenant_id = v_tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'room'

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_context_bindings binding
                JOIN public.work_items item
                  ON item.id = binding.work_item_id
                 AND item.tenant_id = binding.tenant_id
                WHERE binding.tenant_id = v_tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind = 'task'
                  AND item.created_by_actor_id = v_actor_id

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM accessible_tasks ta
                JOIN public.work_items item
                  ON item.id = ta.work_item_id
                 AND item.tenant_id = v_tenant_id
                JOIN public.document_context_bindings binding
                  ON binding.work_item_id = item.id
                 AND binding.tenant_id = item.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'task'

                UNION ALL

                SELECT binding.document_id,
                       CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
                FROM public.personal_wikis wiki
                JOIN public.document_context_bindings binding
                  ON binding.wiki_id = wiki.id
                 AND binding.tenant_id = wiki.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind IN ('wiki_source', 'wiki_page')
                WHERE wiki.tenant_id = v_tenant_id
                  AND wiki.owner_actor_id = v_actor_id
                  AND wiki.deleted_at IS NULL
            ),
            granted AS (
                SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
                FROM raw_grants rg
                GROUP BY rg.document_id
            ),
            wiki_pages AS (
                SELECT DISTINCT page.document_id
                FROM public.document_context_bindings page
                WHERE page.tenant_id = v_tenant_id
                  AND page.binding_kind = 'wiki_page'
            )
            SELECT d.id,
                   v_tenant_id,
                   v_actor_id,
                   v_actor_kind,
                   v_actor_display_name,
                   true,
                   (wp.document_id IS NULL) AND g.role_rank >= 2,
                   (wp.document_id IS NULL) AND g.role_rank >= 3,
                   true,
                   CASE
                       WHEN wp.document_id IS NOT NULL THEN 'viewer'
                       WHEN g.role_rank = 4 THEN 'owner'
                       WHEN g.role_rank = 3 THEN 'manager'
                       WHEN g.role_rank = 2 THEN 'editor'
                       ELSE 'viewer'
                   END,
                   CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                       'schema_version', 2,
                       'source_id', 'owner:' || d.id,
                       'source_version', 1,
                       'source_kind', 'owner',
                       'status', 'active',
                       'role', 'owner',
                       'grantor_actor_id', d.owner_actor_id,
                       'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                       'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                       'created_at', d.created_at,
                       'updated_at', d.updated_at
                   ))
                   ELSE '[]'::jsonb END
            FROM granted g
            JOIN public.documents d
              ON d.id = g.document_id
             AND d.tenant_id = v_tenant_id
             AND d.status = 'active'
            LEFT JOIN wiki_pages wp
              ON wp.document_id = d.id;
        ELSE
            RETURN QUERY
            WITH owned_agents AS (
                SELECT reg.actor_id
                FROM public.agent_registrations reg
                WHERE reg.tenant_id = v_tenant_id
                  AND COALESCE(
                      reg.user_artifact_owner_actor_id,
                      reg.represented_human_actor_id,
                      reg.created_by_actor_id
                  ) = v_actor_id
            ),
            participating_root_rooms AS MATERIALIZED (
                SELECT access_room.id AS root_room_id
                FROM public.active_room_members member
                JOIN public.rooms access_room
                  ON access_room.id = member.room_id
                 AND access_room.tenant_id = member.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_member_states rms
                  ON rms.room_id = access_room.id
                 AND rms.actor_id = v_actor_id
                 AND rms.participation_epoch_id = member.membership_epoch_id
                 AND rms.left_at IS NOT NULL
                WHERE member.actor_id = v_actor_id
                  AND member.tenant_id = v_tenant_id
                  AND rms.room_id IS NULL
            ),
            participating_rooms AS MATERIALIZED (
                SELECT prr.root_room_id AS room_id
                FROM participating_root_rooms prr
                UNION ALL
                SELECT child.id AS room_id
                FROM participating_root_rooms prr
                JOIN public.rooms child
                  ON child.parent_room_id = prr.root_room_id
                 AND child.tenant_id = v_tenant_id
                 AND child.deleted_at IS NULL
                 AND child.deletion_started_at IS NULL
                 AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = v_actor_id)
            ),
            canceled_inbox_candidates AS MATERIALIZED (
                SELECT DISTINCT ari.source_message_id AS message_id
                FROM public.agent_runtime_inputs ari
                WHERE EXISTS (SELECT 1 FROM participating_rooms)
                  AND ari.source_kind = 'inbox'
                  AND ari.source_message_id IS NOT NULL
                  AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
            ),
            withdrawn_message_ids AS MATERIALIZED (
                SELECT c.message_id
                FROM canceled_inbox_candidates c
                LEFT JOIN public.agent_runtime_inputs rem
                  ON rem.source_kind = 'inbox'
                 AND rem.source_message_id = c.message_id
                 AND (rem.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
                WHERE rem.source_message_id IS NULL
            ),
            withdrawn_candidate_bindings AS MATERIALIZED (
                SELECT DISTINCT ON (b.id)
                       b.id AS binding_id,
                       b.tenant_id,
                       b.room_id,
                       b.document_id,
                       b.role,
                       b.access_epoch,
                       b.updated_at AS binding_updated_at,
                       d.owner_actor_kind,
                       m.id AS message_id,
                       m.created_at AS message_created_at
                FROM withdrawn_message_ids wmi
                JOIN public.messages m
                  ON m.id = wmi.message_id
                 AND m.tenant_id = v_tenant_id
                JOIN public.rooms mr
                  ON mr.id = m.room_id
                 AND mr.tenant_id = m.tenant_id
                CROSS JOIN LATERAL (
                    SELECT elem->>'document_id' AS document_id
                    FROM jsonb_array_elements(m.attachments) elem
                    WHERE m.attachments <> '[]'::jsonb
                      AND COALESCE(elem->>'document_id', '') <> ''
                    UNION
                    SELECT seg->>'document_id' AS document_id
                    FROM jsonb_array_elements(m.segments) seg
                    WHERE COALESCE(seg->>'document_id', '') <> ''
                ) doc_ref
                JOIN public.document_context_bindings b
                  ON b.tenant_id = v_tenant_id
                 AND b.document_id = doc_ref.document_id
                 AND b.binding_kind = 'room'
                 AND b.status = 'active'
                 AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
                JOIN participating_rooms pr
                  ON pr.room_id = b.room_id
                JOIN public.documents d
                  ON d.id = b.document_id
                 AND d.tenant_id = b.tenant_id
                ORDER BY b.id, m.created_at ASC, m.id ASC
            ),
            withdrawn_binding_rooms AS MATERIALIZED (
                SELECT wcb.binding_id,
                       wcb.tenant_id,
                       wcb.room_id,
                       wcb.document_id,
                       wcb.message_id,
                       sr.id AS scope_room_id
                FROM withdrawn_candidate_bindings wcb
                JOIN public.rooms sr
                  ON sr.tenant_id = wcb.tenant_id
                 AND (sr.id = wcb.room_id OR sr.parent_room_id = wcb.room_id)
            ),
            withdrawn_upload_bindings AS MATERIALIZED (
                SELECT DISTINCT wbr.binding_id
                FROM withdrawn_binding_rooms wbr
                JOIN public.room_events upload_evt
                  ON upload_evt.tenant_id = wbr.tenant_id
                 AND upload_evt.room_id = wbr.scope_room_id
                 AND upload_evt.event_type = 'document.created'
                 AND upload_evt.resource_id = wbr.document_id
            ),
            withdrawn_doc_events AS MATERIALIZED (
                SELECT wcb.binding_id,
                       MAX(de.sequence) FILTER (
                           WHERE de.event_type = 'document.binding_updated'
                             AND de.resource_kind = 'binding_context'
                             AND de.resource_id LIKE ('room_standalone:' || wcb.room_id || '|%')
                       ) AS max_standalone_seq,
                       MAX(de.sequence) FILTER (
                           WHERE de.event_type = 'document.trashed'
                              OR (de.event_type = 'document.binding_updated'
                                  AND de.resource_kind = 'binding_context'
                                  AND de.resource_id LIKE ('room_removed:' || wcb.room_id || '|%'))
                       ) AS max_revocation_seq,
                       bool_or(de.event_type = 'document.created' AND de.occurred_at < wcb.message_created_at) AS has_created_before_msg,
                       bool_or(
                           de.event_type = 'document.binding_updated'
                           AND de.resource_kind = 'binding_context'
                           AND de.resource_id LIKE ('room_message_attachment:' || wcb.room_id || '|%')
                       ) AS has_msg_bind,
                       bool_or(de.event_type = 'document.trashed') AS has_trashed
                FROM withdrawn_candidate_bindings wcb
                JOIN public.document_events de
                  ON de.tenant_id = wcb.tenant_id
                 AND de.document_id = wcb.document_id
                 AND de.event_type IN ('document.binding_updated', 'document.trashed', 'document.created')
                GROUP BY wcb.binding_id
            ),
            kept_withdrawn_bindings AS MATERIALIZED (
                SELECT DISTINCT wbr.binding_id
                FROM withdrawn_binding_rooms wbr
                JOIN public.messages vm
                  ON vm.tenant_id = wbr.tenant_id
                 AND vm.room_id = wbr.scope_room_id
                 AND vm.id <> wbr.message_id
                 AND ((vm.attachments <> '[]'::jsonb AND vm.attachments @> jsonb_build_array(jsonb_build_object('document_id', wbr.document_id)))
                      OR vm.segments @> jsonb_build_array(jsonb_build_object('document_id', wbr.document_id)))
                LEFT JOIN withdrawn_message_ids vm_w ON vm_w.message_id = vm.id
                WHERE vm_w.message_id IS NULL
                UNION
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                WHERE wcb.role = 'viewer'
                UNION
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                JOIN withdrawn_doc_events wde ON wde.binding_id = wcb.binding_id
                LEFT JOIN withdrawn_upload_bindings wub ON wub.binding_id = wcb.binding_id
                WHERE (wde.max_standalone_seq IS NOT NULL AND wde.max_standalone_seq >= COALESCE(wde.max_revocation_seq, 0))
                   OR (
                       (wcb.role = 'editor' OR wcb.owner_actor_kind = 'agent')
                       AND wcb.access_epoch = 1
                       AND wcb.binding_updated_at < wcb.message_created_at
                       AND COALESCE(wde.has_created_before_msg, false)
                       AND wub.binding_id IS NULL
                       AND NOT COALESCE(wde.has_msg_bind, false)
                       AND NOT COALESCE(wde.has_trashed, false)
                   )
            ),
            suppressed_room_bindings AS MATERIALIZED (
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                LEFT JOIN kept_withdrawn_bindings kb ON kb.binding_id = wcb.binding_id
                WHERE kb.binding_id IS NULL
            ),
            accessible_tasks AS (
                SELECT assignment.work_item_id
                FROM public.work_item_assignments assignment
                WHERE assignment.actor_id = v_actor_id
                  AND assignment.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_description_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_comment_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT grant_row.work_item_id
                FROM public.work_item_access_grants grant_row
                WHERE grant_row.actor_id = v_actor_id
                  AND grant_row.tenant_id = v_tenant_id
            ),
            raw_grants AS (
                SELECT d.id AS document_id, 4 AS role_rank
                FROM public.documents d
                WHERE d.tenant_id = v_tenant_id
                  AND d.owner_actor_id = v_actor_id
                  AND d.status = 'active'

                UNION ALL

                SELECT d.id AS document_id, 4 AS role_rank
                FROM owned_agents oa
                JOIN public.documents d
                  ON d.tenant_id = v_tenant_id
                 AND d.owner_actor_id = oa.actor_id
                 AND d.status = 'active'
                 AND d.owner_actor_kind = 'agent'

                UNION ALL

                SELECT collab.document_id,
                       CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_direct_collaborators collab
                WHERE collab.target_actor_id = v_actor_id
                  AND collab.tenant_id = v_tenant_id
                  AND collab.status = 'active'

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM participating_rooms pr
                JOIN public.document_context_bindings binding
                  ON binding.room_id = pr.room_id
                 AND binding.tenant_id = v_tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'room'
                LEFT JOIN suppressed_room_bindings srb
                  ON srb.binding_id = binding.id
                WHERE srb.binding_id IS NULL

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_context_bindings binding
                JOIN public.work_items item
                  ON item.id = binding.work_item_id
                 AND item.tenant_id = binding.tenant_id
                WHERE binding.tenant_id = v_tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind = 'task'
                  AND item.created_by_actor_id = v_actor_id

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM accessible_tasks ta
                JOIN public.work_items item
                  ON item.id = ta.work_item_id
                 AND item.tenant_id = v_tenant_id
                JOIN public.document_context_bindings binding
                  ON binding.work_item_id = item.id
                 AND binding.tenant_id = item.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'task'

                UNION ALL

                SELECT binding.document_id,
                       CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
                FROM public.personal_wikis wiki
                JOIN public.document_context_bindings binding
                  ON binding.wiki_id = wiki.id
                 AND binding.tenant_id = wiki.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind IN ('wiki_source', 'wiki_page')
                WHERE wiki.tenant_id = v_tenant_id
                  AND wiki.owner_actor_id = v_actor_id
                  AND wiki.deleted_at IS NULL
            ),
            granted AS (
                SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
                FROM raw_grants rg
                GROUP BY rg.document_id
            ),
            tenant_captures AS MATERIALIZED (
                SELECT cap.id AS capture_id, cap.tenant_id, cap.room_id,
                       cap.created_by_actor_id, cap.created_at, cap.hidden_at,
                       cap.transcript_document_id, cap.document_id, cap.source_audio_document_id
                FROM public.capture_sessions cap
                WHERE cap.tenant_id = v_tenant_id
            ),
            capture_rooms AS MATERIALIZED (
                SELECT tc.capture_id, tc.tenant_id, tc.room_id,
                       tc.created_at, access_room.id AS access_room_id,
                       (
                           tc.created_by_actor_id = v_actor_id
                           AND (
                               access_room.direct_human_actor_id = v_actor_id
                               OR access_room.channel_human_actor_id = v_actor_id
                               OR (access_room.side_chat_kind = 'btw' AND access_room.owner_human_actor_id = v_actor_id)
                           )
                       ) AS is_personal_creator,
                       membership.membership_epoch_id,
                       membership.joined_at,
                       COALESCE(parent_floor.floor_room_seq, 0::bigint) AS parent_floor_seq,
                       COALESCE(room_floor.floor_room_seq, 0::bigint) AS room_floor_seq,
                       parent_floor.updated_at AS parent_floor_updated_at,
                       room_floor.updated_at AS room_floor_updated_at
                FROM tenant_captures tc
                JOIN public.rooms room
                  ON room.id = tc.room_id
                 AND room.tenant_id = tc.tenant_id
                 AND room.deleted_at IS NULL
                 AND room.deletion_started_at IS NULL
                 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
                JOIN public.rooms access_room
                  ON access_room.id = COALESCE(room.parent_room_id, room.id)
                 AND access_room.tenant_id = room.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_members membership
                  ON membership.tenant_id = tc.tenant_id
                 AND membership.room_id = access_room.id
                 AND membership.actor_id = v_actor_id
                LEFT JOIN public.room_membership_event_floors parent_floor
                  ON parent_floor.membership_epoch_id = membership.membership_epoch_id
                 AND parent_floor.room_id = access_room.id
                LEFT JOIN public.room_membership_event_floors room_floor
                  ON room_floor.membership_epoch_id = membership.membership_epoch_id
                 AND room_floor.room_id = room.id
                WHERE tc.hidden_at IS NULL
            ),
            capture_member_states AS (
                SELECT rms.room_id,
                       bool_or(rms.left_at IS NOT NULL AND (cr.membership_epoch_id IS NULL OR rms.participation_epoch_id IS NULL OR rms.participation_epoch_id = cr.membership_epoch_id)) AS departed_personal,
                       bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id = cr.membership_epoch_id) AS departed_member,
                       bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id IS DISTINCT FROM cr.membership_epoch_id) AS had_prior_departure
                FROM (SELECT DISTINCT cr0.access_room_id, cr0.membership_epoch_id FROM capture_rooms cr0) cr
                JOIN public.room_member_states rms
                  ON rms.room_id = cr.access_room_id
                 AND rms.actor_id = v_actor_id
                GROUP BY rms.room_id
            ),
            capture_rejoin_events AS (
                SELECT ev.room_id,
                       bool_or(
                           (ev.event_type = 'room.member.removed' AND ev.room_seq <= cr.parent_floor_seq)
                           OR (ev.event_type = 'room.participation.changed' AND ev.payload ->> 'status' = 'left' AND ev.room_seq <= cr.parent_floor_seq)
                       ) AS had_prior_exit,
                       COUNT(*) FILTER (WHERE ev.event_type = 'room.member.added') > 1 AS had_multi_add,
                       MAX(ev.occurred_at) FILTER (
                           WHERE ev.room_seq <= cr.parent_floor_seq
                             AND (
                                 (ev.event_type = 'room.participation.changed' AND ev.payload ->> 'status' IN ('left', 'joined'))
                                 OR ev.event_type = 'room.member.removed'
                                 OR ev.event_type = 'room.member.added'
                             )
                       ) AS rejoin_event_at
                FROM (
                    SELECT DISTINCT cr0.access_room_id, cr0.tenant_id, cr0.parent_floor_seq
                    FROM capture_rooms cr0
                    WHERE cr0.membership_epoch_id IS NOT NULL
                      AND (cr0.parent_floor_seq > 0 OR cr0.room_floor_seq > 0 OR cr0.parent_floor_updated_at IS NOT NULL OR cr0.room_floor_updated_at IS NOT NULL)
                ) cr
                JOIN public.room_events ev
                  ON ev.room_id = cr.access_room_id
                 AND ev.tenant_id = cr.tenant_id
                 AND ev.resource_id = v_actor_id
                 AND ev.event_type IN ('room.member.removed', 'room.participation.changed', 'room.member.added')
                GROUP BY ev.room_id
            ),
            capture_starting_seq AS (
                SELECT cr.capture_id, MIN(cap_ev.room_seq) AS starting_room_seq
                FROM (
                    SELECT DISTINCT cr0.capture_id, cr0.room_id, cr0.tenant_id
                    FROM capture_rooms cr0
                    WHERE cr0.membership_epoch_id IS NOT NULL
                      AND cr0.room_floor_seq > 0
                ) cr
                JOIN public.room_events cap_ev
                  ON cap_ev.room_id = cr.room_id
                 AND cap_ev.tenant_id = cr.tenant_id
                 AND cap_ev.event_type = 'capture.session.changed'
                 AND cap_ev.payload ->> 'status' = 'starting'
                 AND cap_ev.resource_id = cr.capture_id
                GROUP BY cr.capture_id
            ),
            allowed_captures AS (
                SELECT cr.capture_id
                FROM capture_rooms cr
                LEFT JOIN capture_member_states cms ON cms.room_id = cr.access_room_id
                LEFT JOIN capture_rejoin_events cre ON cre.room_id = cr.access_room_id
                LEFT JOIN capture_starting_seq css ON css.capture_id = cr.capture_id
                WHERE (cr.is_personal_creator AND NOT COALESCE(cms.departed_personal, false))
                   OR (
                       cr.membership_epoch_id IS NOT NULL
                       AND NOT COALESCE(cms.departed_member, false)
                       AND (
                           (cr.parent_floor_seq = 0 AND cr.room_floor_seq = 0 AND cr.parent_floor_updated_at IS NULL AND cr.room_floor_updated_at IS NULL)
                           OR (
                               cr.parent_floor_updated_at IS NULL
                               AND cr.room_floor_updated_at IS NULL
                               AND NOT (
                                   COALESCE(cms.had_prior_departure, false)
                                   OR COALESCE(cre.had_prior_exit, false)
                                   OR COALESCE(cre.had_multi_add, false)
                               )
                           )
                           OR (
                               CASE
                                   WHEN cr.room_floor_seq > 0 THEN
                                       CASE
                                           WHEN css.starting_room_seq IS NOT NULL THEN css.starting_room_seq > cr.room_floor_seq
                                           ELSE cr.created_at >= GREATEST(
                                               cr.joined_at,
                                               COALESCE(cr.parent_floor_updated_at, cr.joined_at),
                                               COALESCE(cr.room_floor_updated_at, cr.joined_at),
                                               COALESCE(cre.rejoin_event_at, cr.joined_at)
                                           )
                                       END
                                   ELSE cr.created_at >= GREATEST(
                                       cr.joined_at,
                                       COALESCE(cr.parent_floor_updated_at, cr.joined_at),
                                       COALESCE(cr.room_floor_updated_at, cr.joined_at),
                                       COALESCE(cre.rejoin_event_at, cr.joined_at)
                                   )
                               END
                           )
                       )
                   )
            ),
            blocked_capture_docs AS (
                SELECT DISTINCT doc_ids.document_id
                FROM tenant_captures tc
                LEFT JOIN allowed_captures ac ON ac.capture_id = tc.capture_id
                CROSS JOIN LATERAL (
                    VALUES (tc.transcript_document_id), (tc.document_id), (tc.source_audio_document_id)
                ) AS doc_ids(document_id)
                WHERE ac.capture_id IS NULL
                  AND doc_ids.document_id IS NOT NULL
            ),
            wiki_pages AS (
                SELECT DISTINCT page.document_id
                FROM public.document_context_bindings page
                WHERE page.tenant_id = v_tenant_id
                  AND page.binding_kind = 'wiki_page'
            )
            SELECT d.id,
                   v_tenant_id,
                   v_actor_id,
                   v_actor_kind,
                   v_actor_display_name,
                   true,
                   (wp.document_id IS NULL) AND g.role_rank >= 2,
                   (wp.document_id IS NULL) AND g.role_rank >= 3,
                   true,
                   CASE
                       WHEN wp.document_id IS NOT NULL THEN 'viewer'
                       WHEN g.role_rank = 4 THEN 'owner'
                       WHEN g.role_rank = 3 THEN 'manager'
                       WHEN g.role_rank = 2 THEN 'editor'
                       ELSE 'viewer'
                   END,
                   CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                       'schema_version', 2,
                       'source_id', 'owner:' || d.id,
                       'source_version', 1,
                       'source_kind', 'owner',
                       'status', 'active',
                       'role', 'owner',
                       'grantor_actor_id', d.owner_actor_id,
                       'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                       'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                       'created_at', d.created_at,
                       'updated_at', d.updated_at
                   ))
                   ELSE '[]'::jsonb END
            FROM granted g
            JOIN public.documents d
              ON d.id = g.document_id
             AND d.tenant_id = v_tenant_id
             AND d.status = 'active'
            LEFT JOIN wiki_pages wp
              ON wp.document_id = d.id
            LEFT JOIN blocked_capture_docs bcd
              ON bcd.document_id = d.id
            WHERE bcd.document_id IS NULL;
        END IF;
    ELSIF v_candidate_count <= 200 THEN
        IF NOT v_has_canceled_inbox AND NOT v_has_captures THEN
            RETURN QUERY
            WITH candidate_docs AS MATERIALIZED (
                SELECT d.id,
                       d.tenant_id,
                       d.owner_actor_id,
                       d.owner_actor_kind,
                       d.created_at,
                       d.updated_at
                FROM (
                    SELECT DISTINCT req_id
                    FROM unnest(p_document_ids) AS req(req_id)
                    WHERE req_id IS NOT NULL
                ) req
                JOIN public.documents d
                  ON d.id = req.req_id
                 AND d.tenant_id = v_tenant_id
                 AND d.status = 'active'
            ),
            candidate_room_bindings AS MATERIALIZED (
                SELECT d.id AS document_id,
                       d.owner_actor_kind,
                       binding.id AS binding_id,
                       binding.tenant_id,
                       binding.room_id,
                       binding.role,
                       binding.access_epoch,
                       binding.updated_at AS binding_updated_at
                FROM candidate_docs d
                JOIN public.document_context_bindings binding
                  ON binding.document_id = d.id
                 AND binding.tenant_id = d.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'room'
                JOIN public.rooms room
                  ON room.id = binding.room_id
                 AND room.tenant_id = binding.tenant_id
                 AND room.deleted_at IS NULL
                 AND room.deletion_started_at IS NULL
                 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
                JOIN public.rooms access_room
                  ON access_room.id = COALESCE(room.parent_room_id, room.id)
                 AND access_room.tenant_id = binding.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                JOIN public.active_room_members member
                  ON member.room_id = access_room.id
                 AND member.actor_id = v_actor_id
                 AND member.tenant_id = binding.tenant_id
                LEFT JOIN public.room_member_states rms
                  ON rms.room_id = access_room.id
                 AND rms.actor_id = v_actor_id
                 AND rms.participation_epoch_id = member.membership_epoch_id
                 AND rms.left_at IS NOT NULL
                WHERE d.owner_actor_id <> v_actor_id
                  AND rms.room_id IS NULL
            ),
            candidate_task_bindings AS MATERIALIZED (
                SELECT d.id AS document_id,
                       binding.work_item_id,
                       binding.tenant_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM candidate_docs d
                JOIN public.document_context_bindings binding
                  ON binding.document_id = d.id
                 AND binding.tenant_id = d.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'task'
                WHERE d.owner_actor_id <> v_actor_id
            ),
            raw_grants AS (
                SELECT d.id AS document_id, 4 AS role_rank
                FROM candidate_docs d
                WHERE d.owner_actor_id = v_actor_id

                UNION ALL

                SELECT d.id AS document_id, 4 AS role_rank
                FROM candidate_docs d
                JOIN public.agent_registrations reg
                  ON reg.actor_id = d.owner_actor_id
                 AND reg.tenant_id = d.tenant_id
                WHERE d.owner_actor_id <> v_actor_id
                  AND d.owner_actor_kind = 'agent'
                  AND COALESCE(
                      reg.user_artifact_owner_actor_id,
                      reg.represented_human_actor_id,
                      reg.created_by_actor_id
                  ) = v_actor_id

                UNION ALL

                SELECT d.id AS document_id,
                       CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM candidate_docs d
                JOIN public.document_direct_collaborators collab
                  ON collab.document_id = d.id
                 AND collab.target_actor_id = v_actor_id
                 AND collab.tenant_id = d.tenant_id
                 AND collab.status = 'active'
                WHERE d.owner_actor_id <> v_actor_id

                UNION ALL

                SELECT crb.document_id,
                       CASE crb.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM candidate_room_bindings crb

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                WHERE item.created_by_actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_assignments assignment
                  ON assignment.work_item_id = item.id
                 AND assignment.tenant_id = item.tenant_id
                 AND assignment.actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_description_references reference
                  ON reference.work_item_id = item.id
                 AND reference.tenant_id = item.tenant_id
                 AND reference.actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_comment_references reference
                  ON reference.work_item_id = item.id
                 AND reference.tenant_id = item.tenant_id
                 AND reference.actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_access_grants grant_row
                  ON grant_row.work_item_id = item.id
                 AND grant_row.tenant_id = item.tenant_id
                 AND grant_row.actor_id = v_actor_id

                UNION ALL

                SELECT d.id AS document_id,
                       CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
                FROM candidate_docs d
                JOIN public.document_context_bindings binding
                  ON binding.document_id = d.id
                 AND binding.tenant_id = d.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind IN ('wiki_source', 'wiki_page')
                JOIN public.personal_wikis wiki
                  ON wiki.id = binding.wiki_id
                 AND wiki.tenant_id = binding.tenant_id
                 AND wiki.deleted_at IS NULL
                 AND wiki.owner_actor_id = v_actor_id
                WHERE d.owner_actor_id <> v_actor_id
            ),
            granted AS (
                SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
                FROM raw_grants rg
                GROUP BY rg.document_id
            ),
            wiki_pages AS (
                SELECT DISTINCT page.document_id
                FROM public.document_context_bindings page
                WHERE page.tenant_id = v_tenant_id
                  AND page.binding_kind = 'wiki_page'
                  AND page.document_id = ANY(p_document_ids)
            )
            SELECT d.id,
                   v_tenant_id,
                   v_actor_id,
                   v_actor_kind,
                   v_actor_display_name,
                   true,
                   (wp.document_id IS NULL) AND g.role_rank >= 2,
                   (wp.document_id IS NULL) AND g.role_rank >= 3,
                   true,
                   CASE
                       WHEN wp.document_id IS NOT NULL THEN 'viewer'
                       WHEN g.role_rank = 4 THEN 'owner'
                       WHEN g.role_rank = 3 THEN 'manager'
                       WHEN g.role_rank = 2 THEN 'editor'
                       ELSE 'viewer'
                   END,
                   CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                       'schema_version', 2,
                       'source_id', 'owner:' || d.id,
                       'source_version', 1,
                       'source_kind', 'owner',
                       'status', 'active',
                       'role', 'owner',
                       'grantor_actor_id', d.owner_actor_id,
                       'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                       'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                       'created_at', d.created_at,
                       'updated_at', d.updated_at
                   ))
                   ELSE '[]'::jsonb END
            FROM granted g
            JOIN candidate_docs d
              ON d.id = g.document_id
            LEFT JOIN wiki_pages wp
              ON wp.document_id = d.id;
        ELSE
            RETURN QUERY
            WITH candidate_docs AS MATERIALIZED (
                SELECT d.id,
                       d.tenant_id,
                       d.owner_actor_id,
                       d.owner_actor_kind,
                       d.created_at,
                       d.updated_at
                FROM (
                    SELECT DISTINCT req_id
                    FROM unnest(p_document_ids) AS req(req_id)
                    WHERE req_id IS NOT NULL
                ) req
                JOIN public.documents d
                  ON d.id = req.req_id
                 AND d.tenant_id = v_tenant_id
                 AND d.status = 'active'
            ),
            candidate_room_bindings AS MATERIALIZED (
                SELECT d.id AS document_id,
                       d.owner_actor_kind,
                       binding.id AS binding_id,
                       binding.tenant_id,
                       binding.room_id,
                       binding.role,
                       binding.access_epoch,
                       binding.updated_at AS binding_updated_at
                FROM candidate_docs d
                JOIN public.document_context_bindings binding
                  ON binding.document_id = d.id
                 AND binding.tenant_id = d.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'room'
                JOIN public.rooms room
                  ON room.id = binding.room_id
                 AND room.tenant_id = binding.tenant_id
                 AND room.deleted_at IS NULL
                 AND room.deletion_started_at IS NULL
                 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
                JOIN public.rooms access_room
                  ON access_room.id = COALESCE(room.parent_room_id, room.id)
                 AND access_room.tenant_id = binding.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                JOIN public.active_room_members member
                  ON member.room_id = access_room.id
                 AND member.actor_id = v_actor_id
                 AND member.tenant_id = binding.tenant_id
                LEFT JOIN public.room_member_states rms
                  ON rms.room_id = access_room.id
                 AND rms.actor_id = v_actor_id
                 AND rms.participation_epoch_id = member.membership_epoch_id
                 AND rms.left_at IS NOT NULL
                WHERE d.owner_actor_id <> v_actor_id
                  AND rms.room_id IS NULL
            ),
            canceled_inbox_candidates AS MATERIALIZED (
                SELECT DISTINCT ari.source_message_id AS message_id
                FROM public.agent_runtime_inputs ari
                WHERE EXISTS (SELECT 1 FROM candidate_room_bindings)
                  AND ari.source_kind = 'inbox'
                  AND ari.source_message_id IS NOT NULL
                  AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
            ),
            withdrawn_message_ids AS MATERIALIZED (
                SELECT c.message_id
                FROM canceled_inbox_candidates c
                LEFT JOIN public.agent_runtime_inputs rem
                  ON rem.source_kind = 'inbox'
                 AND rem.source_message_id = c.message_id
                 AND (rem.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
                WHERE rem.source_message_id IS NULL
            ),
            withdrawn_candidate_bindings AS MATERIALIZED (
                SELECT DISTINCT ON (b.binding_id)
                       b.binding_id,
                       b.tenant_id,
                       b.room_id,
                       b.document_id,
                       b.role,
                       b.access_epoch,
                       b.binding_updated_at,
                       b.owner_actor_kind,
                       m.id AS message_id,
                       m.created_at AS message_created_at
                FROM withdrawn_message_ids wmi
                JOIN public.messages m
                  ON m.id = wmi.message_id
                 AND m.tenant_id = v_tenant_id
                JOIN public.rooms mr
                  ON mr.id = m.room_id
                 AND mr.tenant_id = m.tenant_id
                CROSS JOIN LATERAL (
                    SELECT elem->>'document_id' AS document_id
                    FROM jsonb_array_elements(m.attachments) elem
                    WHERE m.attachments <> '[]'::jsonb
                      AND COALESCE(elem->>'document_id', '') <> ''
                    UNION
                    SELECT seg->>'document_id' AS document_id
                    FROM jsonb_array_elements(m.segments) seg
                    WHERE COALESCE(seg->>'document_id', '') <> ''
                ) doc_ref
                JOIN candidate_room_bindings b
                  ON b.document_id = doc_ref.document_id
                 AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
                ORDER BY b.binding_id, m.created_at ASC, m.id ASC
            ),
            withdrawn_binding_rooms AS MATERIALIZED (
                SELECT wcb.binding_id,
                       wcb.tenant_id,
                       wcb.room_id,
                       wcb.document_id,
                       wcb.message_id,
                       sr.id AS scope_room_id
                FROM withdrawn_candidate_bindings wcb
                JOIN public.rooms sr
                  ON sr.tenant_id = wcb.tenant_id
                 AND (sr.id = wcb.room_id OR sr.parent_room_id = wcb.room_id)
            ),
            withdrawn_upload_bindings AS MATERIALIZED (
                SELECT DISTINCT wbr.binding_id
                FROM withdrawn_binding_rooms wbr
                JOIN public.room_events upload_evt
                  ON upload_evt.tenant_id = wbr.tenant_id
                 AND upload_evt.room_id = wbr.scope_room_id
                 AND upload_evt.event_type = 'document.created'
                 AND upload_evt.resource_id = wbr.document_id
            ),
            withdrawn_doc_events AS MATERIALIZED (
                SELECT wcb.binding_id,
                       MAX(de.sequence) FILTER (
                           WHERE de.event_type = 'document.binding_updated'
                             AND de.resource_kind = 'binding_context'
                             AND de.resource_id LIKE ('room_standalone:' || wcb.room_id || '|%')
                       ) AS max_standalone_seq,
                       MAX(de.sequence) FILTER (
                           WHERE de.event_type = 'document.trashed'
                              OR (de.event_type = 'document.binding_updated'
                                  AND de.resource_kind = 'binding_context'
                                  AND de.resource_id LIKE ('room_removed:' || wcb.room_id || '|%'))
                       ) AS max_revocation_seq,
                       bool_or(de.event_type = 'document.created' AND de.occurred_at < wcb.message_created_at) AS has_created_before_msg,
                       bool_or(
                           de.event_type = 'document.binding_updated'
                           AND de.resource_kind = 'binding_context'
                           AND de.resource_id LIKE ('room_message_attachment:' || wcb.room_id || '|%')
                       ) AS has_msg_bind,
                       bool_or(de.event_type = 'document.trashed') AS has_trashed
                FROM withdrawn_candidate_bindings wcb
                JOIN public.document_events de
                  ON de.tenant_id = wcb.tenant_id
                 AND de.document_id = wcb.document_id
                 AND de.event_type IN ('document.binding_updated', 'document.trashed', 'document.created')
                GROUP BY wcb.binding_id
            ),
            kept_withdrawn_bindings AS MATERIALIZED (
                SELECT DISTINCT wbr.binding_id
                FROM withdrawn_binding_rooms wbr
                JOIN public.messages vm
                  ON vm.tenant_id = wbr.tenant_id
                 AND vm.room_id = wbr.scope_room_id
                 AND vm.id <> wbr.message_id
                 AND ((vm.attachments <> '[]'::jsonb AND vm.attachments @> jsonb_build_array(jsonb_build_object('document_id', wbr.document_id)))
                      OR vm.segments @> jsonb_build_array(jsonb_build_object('document_id', wbr.document_id)))
                LEFT JOIN withdrawn_message_ids vm_w ON vm_w.message_id = vm.id
                WHERE vm_w.message_id IS NULL
                UNION
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                WHERE wcb.role = 'viewer'
                UNION
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                JOIN withdrawn_doc_events wde ON wde.binding_id = wcb.binding_id
                LEFT JOIN withdrawn_upload_bindings wub ON wub.binding_id = wcb.binding_id
                WHERE (wde.max_standalone_seq IS NOT NULL AND wde.max_standalone_seq >= COALESCE(wde.max_revocation_seq, 0))
                   OR (
                       (wcb.role = 'editor' OR wcb.owner_actor_kind = 'agent')
                       AND wcb.access_epoch = 1
                       AND wcb.binding_updated_at < wcb.message_created_at
                       AND COALESCE(wde.has_created_before_msg, false)
                       AND wub.binding_id IS NULL
                       AND NOT COALESCE(wde.has_msg_bind, false)
                       AND NOT COALESCE(wde.has_trashed, false)
                   )
            ),
            suppressed_room_bindings AS MATERIALIZED (
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                LEFT JOIN kept_withdrawn_bindings kb ON kb.binding_id = wcb.binding_id
                WHERE kb.binding_id IS NULL
            ),
            candidate_task_bindings AS MATERIALIZED (
                SELECT d.id AS document_id,
                       binding.work_item_id,
                       binding.tenant_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM candidate_docs d
                JOIN public.document_context_bindings binding
                  ON binding.document_id = d.id
                 AND binding.tenant_id = d.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'task'
                WHERE d.owner_actor_id <> v_actor_id
            ),
            raw_grants AS (
                SELECT d.id AS document_id, 4 AS role_rank
                FROM candidate_docs d
                WHERE d.owner_actor_id = v_actor_id

                UNION ALL

                SELECT d.id AS document_id, 4 AS role_rank
                FROM candidate_docs d
                JOIN public.agent_registrations reg
                  ON reg.actor_id = d.owner_actor_id
                 AND reg.tenant_id = d.tenant_id
                WHERE d.owner_actor_id <> v_actor_id
                  AND d.owner_actor_kind = 'agent'
                  AND COALESCE(
                      reg.user_artifact_owner_actor_id,
                      reg.represented_human_actor_id,
                      reg.created_by_actor_id
                  ) = v_actor_id

                UNION ALL

                SELECT d.id AS document_id,
                       CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM candidate_docs d
                JOIN public.document_direct_collaborators collab
                  ON collab.document_id = d.id
                 AND collab.target_actor_id = v_actor_id
                 AND collab.tenant_id = d.tenant_id
                 AND collab.status = 'active'
                WHERE d.owner_actor_id <> v_actor_id

                UNION ALL

                SELECT crb.document_id,
                       CASE crb.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM candidate_room_bindings crb
                LEFT JOIN suppressed_room_bindings srb
                  ON srb.binding_id = crb.binding_id
                WHERE srb.binding_id IS NULL

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                WHERE item.created_by_actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_assignments assignment
                  ON assignment.work_item_id = item.id
                 AND assignment.tenant_id = item.tenant_id
                 AND assignment.actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_description_references reference
                  ON reference.work_item_id = item.id
                 AND reference.tenant_id = item.tenant_id
                 AND reference.actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_comment_references reference
                  ON reference.work_item_id = item.id
                 AND reference.tenant_id = item.tenant_id
                 AND reference.actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_access_grants grant_row
                  ON grant_row.work_item_id = item.id
                 AND grant_row.tenant_id = item.tenant_id
                 AND grant_row.actor_id = v_actor_id

                UNION ALL

                SELECT d.id AS document_id,
                       CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
                FROM candidate_docs d
                JOIN public.document_context_bindings binding
                  ON binding.document_id = d.id
                 AND binding.tenant_id = d.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind IN ('wiki_source', 'wiki_page')
                JOIN public.personal_wikis wiki
                  ON wiki.id = binding.wiki_id
                 AND wiki.tenant_id = binding.tenant_id
                 AND wiki.deleted_at IS NULL
                 AND wiki.owner_actor_id = v_actor_id
                WHERE d.owner_actor_id <> v_actor_id
            ),
            granted AS (
                SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
                FROM raw_grants rg
                GROUP BY rg.document_id
            ),
            tenant_captures AS MATERIALIZED (
                SELECT cap.id AS capture_id, cap.tenant_id, cap.room_id,
                       cap.created_by_actor_id, cap.created_at, cap.hidden_at,
                       cap.transcript_document_id, cap.document_id, cap.source_audio_document_id
                FROM public.capture_sessions cap
                WHERE cap.tenant_id = v_tenant_id
                  AND (
                      cap.transcript_document_id = ANY(p_document_ids)
                      OR cap.document_id = ANY(p_document_ids)
                      OR cap.source_audio_document_id = ANY(p_document_ids)
                  )
            ),
            capture_rooms AS MATERIALIZED (
                SELECT tc.capture_id, tc.tenant_id, tc.room_id,
                       tc.created_at, access_room.id AS access_room_id,
                       (
                           tc.created_by_actor_id = v_actor_id
                           AND (
                               access_room.direct_human_actor_id = v_actor_id
                               OR access_room.channel_human_actor_id = v_actor_id
                               OR (access_room.side_chat_kind = 'btw' AND access_room.owner_human_actor_id = v_actor_id)
                           )
                       ) AS is_personal_creator,
                       membership.membership_epoch_id,
                       membership.joined_at,
                       COALESCE(parent_floor.floor_room_seq, 0::bigint) AS parent_floor_seq,
                       COALESCE(room_floor.floor_room_seq, 0::bigint) AS room_floor_seq,
                       parent_floor.updated_at AS parent_floor_updated_at,
                       room_floor.updated_at AS room_floor_updated_at
                FROM tenant_captures tc
                JOIN public.rooms room
                  ON room.id = tc.room_id
                 AND room.tenant_id = tc.tenant_id
                 AND room.deleted_at IS NULL
                 AND room.deletion_started_at IS NULL
                 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
                JOIN public.rooms access_room
                  ON access_room.id = COALESCE(room.parent_room_id, room.id)
                 AND access_room.tenant_id = room.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_members membership
                  ON membership.tenant_id = tc.tenant_id
                 AND membership.room_id = access_room.id
                 AND membership.actor_id = v_actor_id
                LEFT JOIN public.room_membership_event_floors parent_floor
                  ON parent_floor.membership_epoch_id = membership.membership_epoch_id
                 AND parent_floor.room_id = access_room.id
                LEFT JOIN public.room_membership_event_floors room_floor
                  ON room_floor.membership_epoch_id = membership.membership_epoch_id
                 AND room_floor.room_id = room.id
                WHERE tc.hidden_at IS NULL
            ),
            capture_member_states AS (
                SELECT rms.room_id,
                       bool_or(rms.left_at IS NOT NULL AND (cr.membership_epoch_id IS NULL OR rms.participation_epoch_id IS NULL OR rms.participation_epoch_id = cr.membership_epoch_id)) AS departed_personal,
                       bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id = cr.membership_epoch_id) AS departed_member,
                       bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id IS DISTINCT FROM cr.membership_epoch_id) AS had_prior_departure
                FROM (SELECT DISTINCT cr0.access_room_id, cr0.membership_epoch_id FROM capture_rooms cr0) cr
                JOIN public.room_member_states rms
                  ON rms.room_id = cr.access_room_id
                 AND rms.actor_id = v_actor_id
                GROUP BY rms.room_id
            ),
            capture_rejoin_events AS (
                SELECT ev.room_id,
                       bool_or(
                           (ev.event_type = 'room.member.removed' AND ev.room_seq <= cr.parent_floor_seq)
                           OR (ev.event_type = 'room.participation.changed' AND ev.payload ->> 'status' = 'left' AND ev.room_seq <= cr.parent_floor_seq)
                       ) AS had_prior_exit,
                       COUNT(*) FILTER (WHERE ev.event_type = 'room.member.added') > 1 AS had_multi_add,
                       MAX(ev.occurred_at) FILTER (
                           WHERE ev.room_seq <= cr.parent_floor_seq
                             AND (
                                 (ev.event_type = 'room.participation.changed' AND ev.payload ->> 'status' IN ('left', 'joined'))
                                 OR ev.event_type = 'room.member.removed'
                                 OR ev.event_type = 'room.member.added'
                             )
                       ) AS rejoin_event_at
                FROM (
                    SELECT DISTINCT cr0.access_room_id, cr0.tenant_id, cr0.parent_floor_seq
                    FROM capture_rooms cr0
                    WHERE cr0.membership_epoch_id IS NOT NULL
                      AND (cr0.parent_floor_seq > 0 OR cr0.room_floor_seq > 0 OR cr0.parent_floor_updated_at IS NOT NULL OR cr0.room_floor_updated_at IS NOT NULL)
                ) cr
                JOIN public.room_events ev
                  ON ev.room_id = cr.access_room_id
                 AND ev.tenant_id = cr.tenant_id
                 AND ev.resource_id = v_actor_id
                 AND ev.event_type IN ('room.member.removed', 'room.participation.changed', 'room.member.added')
                GROUP BY ev.room_id
            ),
            capture_starting_seq AS (
                SELECT cr.capture_id, MIN(cap_ev.room_seq) AS starting_room_seq
                FROM (
                    SELECT DISTINCT cr0.capture_id, cr0.room_id, cr0.tenant_id
                    FROM capture_rooms cr0
                    WHERE cr0.membership_epoch_id IS NOT NULL
                      AND cr0.room_floor_seq > 0
                ) cr
                JOIN public.room_events cap_ev
                  ON cap_ev.room_id = cr.room_id
                 AND cap_ev.tenant_id = cr.tenant_id
                 AND cap_ev.event_type = 'capture.session.changed'
                 AND cap_ev.payload ->> 'status' = 'starting'
                 AND cap_ev.resource_id = cr.capture_id
                GROUP BY cr.capture_id
            ),
            allowed_captures AS (
                SELECT cr.capture_id
                FROM capture_rooms cr
                LEFT JOIN capture_member_states cms ON cms.room_id = cr.access_room_id
                LEFT JOIN capture_rejoin_events cre ON cre.room_id = cr.access_room_id
                LEFT JOIN capture_starting_seq css ON css.capture_id = cr.capture_id
                WHERE (cr.is_personal_creator AND NOT COALESCE(cms.departed_personal, false))
                   OR (
                       cr.membership_epoch_id IS NOT NULL
                       AND NOT COALESCE(cms.departed_member, false)
                       AND (
                           (cr.parent_floor_seq = 0 AND cr.room_floor_seq = 0 AND cr.parent_floor_updated_at IS NULL AND cr.room_floor_updated_at IS NULL)
                           OR (
                               cr.parent_floor_updated_at IS NULL
                               AND cr.room_floor_updated_at IS NULL
                               AND NOT (
                                   COALESCE(cms.had_prior_departure, false)
                                   OR COALESCE(cre.had_prior_exit, false)
                                   OR COALESCE(cre.had_multi_add, false)
                               )
                           )
                           OR (
                               CASE
                                   WHEN cr.room_floor_seq > 0 THEN
                                       CASE
                                           WHEN css.starting_room_seq IS NOT NULL THEN css.starting_room_seq > cr.room_floor_seq
                                           ELSE cr.created_at >= GREATEST(
                                               cr.joined_at,
                                               COALESCE(cr.parent_floor_updated_at, cr.joined_at),
                                               COALESCE(cr.room_floor_updated_at, cr.joined_at),
                                               COALESCE(cre.rejoin_event_at, cr.joined_at)
                                           )
                                       END
                                   ELSE cr.created_at >= GREATEST(
                                       cr.joined_at,
                                       COALESCE(cr.parent_floor_updated_at, cr.joined_at),
                                       COALESCE(cr.room_floor_updated_at, cr.joined_at),
                                       COALESCE(cre.rejoin_event_at, cr.joined_at)
                                   )
                               END
                           )
                       )
                   )
            ),
            blocked_capture_docs AS (
                SELECT DISTINCT doc_ids.document_id
                FROM tenant_captures tc
                LEFT JOIN allowed_captures ac ON ac.capture_id = tc.capture_id
                CROSS JOIN LATERAL (
                    VALUES (tc.transcript_document_id), (tc.document_id), (tc.source_audio_document_id)
                ) AS doc_ids(document_id)
                WHERE ac.capture_id IS NULL
                  AND doc_ids.document_id IS NOT NULL
            ),
            wiki_pages AS (
                SELECT DISTINCT page.document_id
                FROM public.document_context_bindings page
                WHERE page.tenant_id = v_tenant_id
                  AND page.binding_kind = 'wiki_page'
                  AND page.document_id = ANY(p_document_ids)
            )
            SELECT d.id,
                   v_tenant_id,
                   v_actor_id,
                   v_actor_kind,
                   v_actor_display_name,
                   true,
                   (wp.document_id IS NULL) AND g.role_rank >= 2,
                   (wp.document_id IS NULL) AND g.role_rank >= 3,
                   true,
                   CASE
                       WHEN wp.document_id IS NOT NULL THEN 'viewer'
                       WHEN g.role_rank = 4 THEN 'owner'
                       WHEN g.role_rank = 3 THEN 'manager'
                       WHEN g.role_rank = 2 THEN 'editor'
                       ELSE 'viewer'
                   END,
                   CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                       'schema_version', 2,
                       'source_id', 'owner:' || d.id,
                       'source_version', 1,
                       'source_kind', 'owner',
                       'status', 'active',
                       'role', 'owner',
                       'grantor_actor_id', d.owner_actor_id,
                       'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                       'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                       'created_at', d.created_at,
                       'updated_at', d.updated_at
                   ))
                   ELSE '[]'::jsonb END
            FROM granted g
            JOIN candidate_docs d
              ON d.id = g.document_id
            LEFT JOIN wiki_pages wp
              ON wp.document_id = d.id
            LEFT JOIN blocked_capture_docs bcd
              ON bcd.document_id = d.id
            WHERE bcd.document_id IS NULL;
        END IF;
    ELSE
        IF NOT v_has_canceled_inbox AND NOT v_has_captures THEN
            RETURN QUERY
            WITH requested_ids AS (
                SELECT DISTINCT req_id
                FROM unnest(p_document_ids) AS req(req_id)
                WHERE req_id IS NOT NULL
            ),
            owned_agents AS (
                SELECT reg.actor_id
                FROM public.agent_registrations reg
                WHERE reg.tenant_id = v_tenant_id
                  AND COALESCE(
                      reg.user_artifact_owner_actor_id,
                      reg.represented_human_actor_id,
                      reg.created_by_actor_id
                  ) = v_actor_id
            ),
            participating_root_rooms AS MATERIALIZED (
                SELECT access_room.id AS root_room_id
                FROM public.active_room_members member
                JOIN public.rooms access_room
                  ON access_room.id = member.room_id
                 AND access_room.tenant_id = member.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_member_states rms
                  ON rms.room_id = access_room.id
                 AND rms.actor_id = v_actor_id
                 AND rms.participation_epoch_id = member.membership_epoch_id
                 AND rms.left_at IS NOT NULL
                WHERE member.actor_id = v_actor_id
                  AND member.tenant_id = v_tenant_id
                  AND rms.room_id IS NULL
            ),
            participating_rooms AS MATERIALIZED (
                SELECT prr.root_room_id AS room_id
                FROM participating_root_rooms prr
                UNION ALL
                SELECT child.id AS room_id
                FROM participating_root_rooms prr
                JOIN public.rooms child
                  ON child.parent_room_id = prr.root_room_id
                 AND child.tenant_id = v_tenant_id
                 AND child.deleted_at IS NULL
                 AND child.deletion_started_at IS NULL
                 AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = v_actor_id)
            ),
            accessible_tasks AS (
                SELECT assignment.work_item_id
                FROM public.work_item_assignments assignment
                WHERE assignment.actor_id = v_actor_id
                  AND assignment.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_description_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_comment_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT grant_row.work_item_id
                FROM public.work_item_access_grants grant_row
                WHERE grant_row.actor_id = v_actor_id
                  AND grant_row.tenant_id = v_tenant_id
            ),
            raw_grants AS (
                SELECT d.id AS document_id, 4 AS role_rank
                FROM public.documents d
                WHERE d.tenant_id = v_tenant_id
                  AND d.owner_actor_id = v_actor_id
                  AND d.status = 'active'

                UNION ALL

                SELECT d.id AS document_id, 4 AS role_rank
                FROM owned_agents oa
                JOIN public.documents d
                  ON d.tenant_id = v_tenant_id
                 AND d.owner_actor_id = oa.actor_id
                 AND d.status = 'active'
                 AND d.owner_actor_kind = 'agent'

                UNION ALL

                SELECT collab.document_id,
                       CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_direct_collaborators collab
                WHERE collab.target_actor_id = v_actor_id
                  AND collab.tenant_id = v_tenant_id
                  AND collab.status = 'active'

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM participating_rooms pr
                JOIN public.document_context_bindings binding
                  ON binding.room_id = pr.room_id
                 AND binding.tenant_id = v_tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'room'

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_context_bindings binding
                JOIN public.work_items item
                  ON item.id = binding.work_item_id
                 AND item.tenant_id = binding.tenant_id
                WHERE binding.tenant_id = v_tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind = 'task'
                  AND item.created_by_actor_id = v_actor_id

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM accessible_tasks ta
                JOIN public.work_items item
                  ON item.id = ta.work_item_id
                 AND item.tenant_id = v_tenant_id
                JOIN public.document_context_bindings binding
                  ON binding.work_item_id = item.id
                 AND binding.tenant_id = item.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'task'

                UNION ALL

                SELECT binding.document_id,
                       CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
                FROM public.personal_wikis wiki
                JOIN public.document_context_bindings binding
                  ON binding.wiki_id = wiki.id
                 AND binding.tenant_id = wiki.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind IN ('wiki_source', 'wiki_page')
                WHERE wiki.tenant_id = v_tenant_id
                  AND wiki.owner_actor_id = v_actor_id
                  AND wiki.deleted_at IS NULL
            ),
            granted AS (
                SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
                FROM raw_grants rg
                JOIN requested_ids req ON req.req_id = rg.document_id
                GROUP BY rg.document_id
            ),
            wiki_pages AS (
                SELECT DISTINCT page.document_id
                FROM public.document_context_bindings page
                WHERE page.tenant_id = v_tenant_id
                  AND page.binding_kind = 'wiki_page'
            )
            SELECT d.id,
                   v_tenant_id,
                   v_actor_id,
                   v_actor_kind,
                   v_actor_display_name,
                   true,
                   (wp.document_id IS NULL) AND g.role_rank >= 2,
                   (wp.document_id IS NULL) AND g.role_rank >= 3,
                   true,
                   CASE
                       WHEN wp.document_id IS NOT NULL THEN 'viewer'
                       WHEN g.role_rank = 4 THEN 'owner'
                       WHEN g.role_rank = 3 THEN 'manager'
                       WHEN g.role_rank = 2 THEN 'editor'
                       ELSE 'viewer'
                   END,
                   CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                       'schema_version', 2,
                       'source_id', 'owner:' || d.id,
                       'source_version', 1,
                       'source_kind', 'owner',
                       'status', 'active',
                       'role', 'owner',
                       'grantor_actor_id', d.owner_actor_id,
                       'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                       'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                       'created_at', d.created_at,
                       'updated_at', d.updated_at
                   ))
                   ELSE '[]'::jsonb END
            FROM granted g
            JOIN public.documents d
              ON d.id = g.document_id
             AND d.tenant_id = v_tenant_id
             AND d.status = 'active'
            LEFT JOIN wiki_pages wp
              ON wp.document_id = d.id;
        ELSE
            RETURN QUERY
            WITH requested_ids AS (
                SELECT DISTINCT req_id
                FROM unnest(p_document_ids) AS req(req_id)
                WHERE req_id IS NOT NULL
            ),
            owned_agents AS (
                SELECT reg.actor_id
                FROM public.agent_registrations reg
                WHERE reg.tenant_id = v_tenant_id
                  AND COALESCE(
                      reg.user_artifact_owner_actor_id,
                      reg.represented_human_actor_id,
                      reg.created_by_actor_id
                  ) = v_actor_id
            ),
            participating_root_rooms AS MATERIALIZED (
                SELECT access_room.id AS root_room_id
                FROM public.active_room_members member
                JOIN public.rooms access_room
                  ON access_room.id = member.room_id
                 AND access_room.tenant_id = member.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_member_states rms
                  ON rms.room_id = access_room.id
                 AND rms.actor_id = v_actor_id
                 AND rms.participation_epoch_id = member.membership_epoch_id
                 AND rms.left_at IS NOT NULL
                WHERE member.actor_id = v_actor_id
                  AND member.tenant_id = v_tenant_id
                  AND rms.room_id IS NULL
            ),
            participating_rooms AS MATERIALIZED (
                SELECT prr.root_room_id AS room_id
                FROM participating_root_rooms prr
                UNION ALL
                SELECT child.id AS room_id
                FROM participating_root_rooms prr
                JOIN public.rooms child
                  ON child.parent_room_id = prr.root_room_id
                 AND child.tenant_id = v_tenant_id
                 AND child.deleted_at IS NULL
                 AND child.deletion_started_at IS NULL
                 AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = v_actor_id)
            ),
            canceled_inbox_candidates AS MATERIALIZED (
                SELECT DISTINCT ari.source_message_id AS message_id
                FROM public.agent_runtime_inputs ari
                WHERE EXISTS (SELECT 1 FROM participating_rooms)
                  AND ari.source_kind = 'inbox'
                  AND ari.source_message_id IS NOT NULL
                  AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
            ),
            withdrawn_message_ids AS MATERIALIZED (
                SELECT c.message_id
                FROM canceled_inbox_candidates c
                LEFT JOIN public.agent_runtime_inputs rem
                  ON rem.source_kind = 'inbox'
                 AND rem.source_message_id = c.message_id
                 AND (rem.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
                WHERE rem.source_message_id IS NULL
            ),
            withdrawn_candidate_bindings AS MATERIALIZED (
                SELECT DISTINCT ON (b.id)
                       b.id AS binding_id,
                       b.tenant_id,
                       b.room_id,
                       b.document_id,
                       b.role,
                       b.access_epoch,
                       b.updated_at AS binding_updated_at,
                       d.owner_actor_kind,
                       m.id AS message_id,
                       m.created_at AS message_created_at
                FROM withdrawn_message_ids wmi
                JOIN public.messages m
                  ON m.id = wmi.message_id
                 AND m.tenant_id = v_tenant_id
                JOIN public.rooms mr
                  ON mr.id = m.room_id
                 AND mr.tenant_id = m.tenant_id
                CROSS JOIN LATERAL (
                    SELECT elem->>'document_id' AS document_id
                    FROM jsonb_array_elements(m.attachments) elem
                    WHERE m.attachments <> '[]'::jsonb
                      AND COALESCE(elem->>'document_id', '') <> ''
                    UNION
                    SELECT seg->>'document_id' AS document_id
                    FROM jsonb_array_elements(m.segments) seg
                    WHERE COALESCE(seg->>'document_id', '') <> ''
                ) doc_ref
                JOIN public.document_context_bindings b
                  ON b.tenant_id = v_tenant_id
                 AND b.document_id = doc_ref.document_id
                 AND b.binding_kind = 'room'
                 AND b.status = 'active'
                 AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
                JOIN participating_rooms pr
                  ON pr.room_id = b.room_id
                JOIN public.documents d
                  ON d.id = b.document_id
                 AND d.tenant_id = b.tenant_id
                ORDER BY b.id, m.created_at ASC, m.id ASC
            ),
            withdrawn_binding_rooms AS MATERIALIZED (
                SELECT wcb.binding_id,
                       wcb.tenant_id,
                       wcb.room_id,
                       wcb.document_id,
                       wcb.message_id,
                       sr.id AS scope_room_id
                FROM withdrawn_candidate_bindings wcb
                JOIN public.rooms sr
                  ON sr.tenant_id = wcb.tenant_id
                 AND (sr.id = wcb.room_id OR sr.parent_room_id = wcb.room_id)
            ),
            withdrawn_upload_bindings AS MATERIALIZED (
                SELECT DISTINCT wbr.binding_id
                FROM withdrawn_binding_rooms wbr
                JOIN public.room_events upload_evt
                  ON upload_evt.tenant_id = wbr.tenant_id
                 AND upload_evt.room_id = wbr.scope_room_id
                 AND upload_evt.event_type = 'document.created'
                 AND upload_evt.resource_id = wbr.document_id
            ),
            withdrawn_doc_events AS MATERIALIZED (
                SELECT wcb.binding_id,
                       MAX(de.sequence) FILTER (
                           WHERE de.event_type = 'document.binding_updated'
                             AND de.resource_kind = 'binding_context'
                             AND de.resource_id LIKE ('room_standalone:' || wcb.room_id || '|%')
                       ) AS max_standalone_seq,
                       MAX(de.sequence) FILTER (
                           WHERE de.event_type = 'document.trashed'
                              OR (de.event_type = 'document.binding_updated'
                                  AND de.resource_kind = 'binding_context'
                                  AND de.resource_id LIKE ('room_removed:' || wcb.room_id || '|%'))
                       ) AS max_revocation_seq,
                       bool_or(de.event_type = 'document.created' AND de.occurred_at < wcb.message_created_at) AS has_created_before_msg,
                       bool_or(
                           de.event_type = 'document.binding_updated'
                           AND de.resource_kind = 'binding_context'
                           AND de.resource_id LIKE ('room_message_attachment:' || wcb.room_id || '|%')
                       ) AS has_msg_bind,
                       bool_or(de.event_type = 'document.trashed') AS has_trashed
                FROM withdrawn_candidate_bindings wcb
                JOIN public.document_events de
                  ON de.tenant_id = wcb.tenant_id
                 AND de.document_id = wcb.document_id
                 AND de.event_type IN ('document.binding_updated', 'document.trashed', 'document.created')
                GROUP BY wcb.binding_id
            ),
            kept_withdrawn_bindings AS MATERIALIZED (
                SELECT DISTINCT wbr.binding_id
                FROM withdrawn_binding_rooms wbr
                JOIN public.messages vm
                  ON vm.tenant_id = wbr.tenant_id
                 AND vm.room_id = wbr.scope_room_id
                 AND vm.id <> wbr.message_id
                 AND ((vm.attachments <> '[]'::jsonb AND vm.attachments @> jsonb_build_array(jsonb_build_object('document_id', wbr.document_id)))
                      OR vm.segments @> jsonb_build_array(jsonb_build_object('document_id', wbr.document_id)))
                LEFT JOIN withdrawn_message_ids vm_w ON vm_w.message_id = vm.id
                WHERE vm_w.message_id IS NULL
                UNION
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                WHERE wcb.role = 'viewer'
                UNION
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                JOIN withdrawn_doc_events wde ON wde.binding_id = wcb.binding_id
                LEFT JOIN withdrawn_upload_bindings wub ON wub.binding_id = wcb.binding_id
                WHERE (wde.max_standalone_seq IS NOT NULL AND wde.max_standalone_seq >= COALESCE(wde.max_revocation_seq, 0))
                   OR (
                       (wcb.role = 'editor' OR wcb.owner_actor_kind = 'agent')
                       AND wcb.access_epoch = 1
                       AND wcb.binding_updated_at < wcb.message_created_at
                       AND COALESCE(wde.has_created_before_msg, false)
                       AND wub.binding_id IS NULL
                       AND NOT COALESCE(wde.has_msg_bind, false)
                       AND NOT COALESCE(wde.has_trashed, false)
                   )
            ),
            suppressed_room_bindings AS MATERIALIZED (
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                LEFT JOIN kept_withdrawn_bindings kb ON kb.binding_id = wcb.binding_id
                WHERE kb.binding_id IS NULL
            ),
            accessible_tasks AS (
                SELECT assignment.work_item_id
                FROM public.work_item_assignments assignment
                WHERE assignment.actor_id = v_actor_id
                  AND assignment.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_description_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_comment_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT grant_row.work_item_id
                FROM public.work_item_access_grants grant_row
                WHERE grant_row.actor_id = v_actor_id
                  AND grant_row.tenant_id = v_tenant_id
            ),
            raw_grants AS (
                SELECT d.id AS document_id, 4 AS role_rank
                FROM public.documents d
                WHERE d.tenant_id = v_tenant_id
                  AND d.owner_actor_id = v_actor_id
                  AND d.status = 'active'

                UNION ALL

                SELECT d.id AS document_id, 4 AS role_rank
                FROM owned_agents oa
                JOIN public.documents d
                  ON d.tenant_id = v_tenant_id
                 AND d.owner_actor_id = oa.actor_id
                 AND d.status = 'active'
                 AND d.owner_actor_kind = 'agent'

                UNION ALL

                SELECT collab.document_id,
                       CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_direct_collaborators collab
                WHERE collab.target_actor_id = v_actor_id
                  AND collab.tenant_id = v_tenant_id
                  AND collab.status = 'active'

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM participating_rooms pr
                JOIN public.document_context_bindings binding
                  ON binding.room_id = pr.room_id
                 AND binding.tenant_id = v_tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'room'
                LEFT JOIN suppressed_room_bindings srb
                  ON srb.binding_id = binding.id
                WHERE srb.binding_id IS NULL

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_context_bindings binding
                JOIN public.work_items item
                  ON item.id = binding.work_item_id
                 AND item.tenant_id = binding.tenant_id
                WHERE binding.tenant_id = v_tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind = 'task'
                  AND item.created_by_actor_id = v_actor_id

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM accessible_tasks ta
                JOIN public.work_items item
                  ON item.id = ta.work_item_id
                 AND item.tenant_id = v_tenant_id
                JOIN public.document_context_bindings binding
                  ON binding.work_item_id = item.id
                 AND binding.tenant_id = item.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'task'

                UNION ALL

                SELECT binding.document_id,
                       CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
                FROM public.personal_wikis wiki
                JOIN public.document_context_bindings binding
                  ON binding.wiki_id = wiki.id
                 AND binding.tenant_id = wiki.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind IN ('wiki_source', 'wiki_page')
                WHERE wiki.tenant_id = v_tenant_id
                  AND wiki.owner_actor_id = v_actor_id
                  AND wiki.deleted_at IS NULL
            ),
            granted AS (
                SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
                FROM raw_grants rg
                JOIN requested_ids req ON req.req_id = rg.document_id
                GROUP BY rg.document_id
            ),
            tenant_captures AS MATERIALIZED (
                SELECT cap.id AS capture_id, cap.tenant_id, cap.room_id,
                       cap.created_by_actor_id, cap.created_at, cap.hidden_at,
                       cap.transcript_document_id, cap.document_id, cap.source_audio_document_id
                FROM public.capture_sessions cap
                WHERE cap.tenant_id = v_tenant_id
            ),
            capture_rooms AS MATERIALIZED (
                SELECT tc.capture_id, tc.tenant_id, tc.room_id,
                       tc.created_at, access_room.id AS access_room_id,
                       (
                           tc.created_by_actor_id = v_actor_id
                           AND (
                               access_room.direct_human_actor_id = v_actor_id
                               OR access_room.channel_human_actor_id = v_actor_id
                               OR (access_room.side_chat_kind = 'btw' AND access_room.owner_human_actor_id = v_actor_id)
                           )
                       ) AS is_personal_creator,
                       membership.membership_epoch_id,
                       membership.joined_at,
                       COALESCE(parent_floor.floor_room_seq, 0::bigint) AS parent_floor_seq,
                       COALESCE(room_floor.floor_room_seq, 0::bigint) AS room_floor_seq,
                       parent_floor.updated_at AS parent_floor_updated_at,
                       room_floor.updated_at AS room_floor_updated_at
                FROM tenant_captures tc
                JOIN public.rooms room
                  ON room.id = tc.room_id
                 AND room.tenant_id = tc.tenant_id
                 AND room.deleted_at IS NULL
                 AND room.deletion_started_at IS NULL
                 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
                JOIN public.rooms access_room
                  ON access_room.id = COALESCE(room.parent_room_id, room.id)
                 AND access_room.tenant_id = room.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_members membership
                  ON membership.tenant_id = tc.tenant_id
                 AND membership.room_id = access_room.id
                 AND membership.actor_id = v_actor_id
                LEFT JOIN public.room_membership_event_floors parent_floor
                  ON parent_floor.membership_epoch_id = membership.membership_epoch_id
                 AND parent_floor.room_id = access_room.id
                LEFT JOIN public.room_membership_event_floors room_floor
                  ON room_floor.membership_epoch_id = membership.membership_epoch_id
                 AND room_floor.room_id = room.id
                WHERE tc.hidden_at IS NULL
            ),
            capture_member_states AS (
                SELECT rms.room_id,
                       bool_or(rms.left_at IS NOT NULL AND (cr.membership_epoch_id IS NULL OR rms.participation_epoch_id IS NULL OR rms.participation_epoch_id = cr.membership_epoch_id)) AS departed_personal,
                       bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id = cr.membership_epoch_id) AS departed_member,
                       bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id IS DISTINCT FROM cr.membership_epoch_id) AS had_prior_departure
                FROM (SELECT DISTINCT cr0.access_room_id, cr0.membership_epoch_id FROM capture_rooms cr0) cr
                JOIN public.room_member_states rms
                  ON rms.room_id = cr.access_room_id
                 AND rms.actor_id = v_actor_id
                GROUP BY rms.room_id
            ),
            capture_rejoin_events AS (
                SELECT ev.room_id,
                       bool_or(
                           (ev.event_type = 'room.member.removed' AND ev.room_seq <= cr.parent_floor_seq)
                           OR (ev.event_type = 'room.participation.changed' AND ev.payload ->> 'status' = 'left' AND ev.room_seq <= cr.parent_floor_seq)
                       ) AS had_prior_exit,
                       COUNT(*) FILTER (WHERE ev.event_type = 'room.member.added') > 1 AS had_multi_add,
                       MAX(ev.occurred_at) FILTER (
                           WHERE ev.room_seq <= cr.parent_floor_seq
                             AND (
                                 (ev.event_type = 'room.participation.changed' AND ev.payload ->> 'status' IN ('left', 'joined'))
                                 OR ev.event_type = 'room.member.removed'
                                 OR ev.event_type = 'room.member.added'
                             )
                       ) AS rejoin_event_at
                FROM (
                    SELECT DISTINCT cr0.access_room_id, cr0.tenant_id, cr0.parent_floor_seq
                    FROM capture_rooms cr0
                    WHERE cr0.membership_epoch_id IS NOT NULL
                      AND (cr0.parent_floor_seq > 0 OR cr0.room_floor_seq > 0 OR cr0.parent_floor_updated_at IS NOT NULL OR cr0.room_floor_updated_at IS NOT NULL)
                ) cr
                JOIN public.room_events ev
                  ON ev.room_id = cr.access_room_id
                 AND ev.tenant_id = cr.tenant_id
                 AND ev.resource_id = v_actor_id
                 AND ev.event_type IN ('room.member.removed', 'room.participation.changed', 'room.member.added')
                GROUP BY ev.room_id
            ),
            capture_starting_seq AS (
                SELECT cr.capture_id, MIN(cap_ev.room_seq) AS starting_room_seq
                FROM (
                    SELECT DISTINCT cr0.capture_id, cr0.room_id, cr0.tenant_id
                    FROM capture_rooms cr0
                    WHERE cr0.membership_epoch_id IS NOT NULL
                      AND cr0.room_floor_seq > 0
                ) cr
                JOIN public.room_events cap_ev
                  ON cap_ev.room_id = cr.room_id
                 AND cap_ev.tenant_id = cr.tenant_id
                 AND cap_ev.event_type = 'capture.session.changed'
                 AND cap_ev.payload ->> 'status' = 'starting'
                 AND cap_ev.resource_id = cr.capture_id
                GROUP BY cr.capture_id
            ),
            allowed_captures AS (
                SELECT cr.capture_id
                FROM capture_rooms cr
                LEFT JOIN capture_member_states cms ON cms.room_id = cr.access_room_id
                LEFT JOIN capture_rejoin_events cre ON cre.room_id = cr.access_room_id
                LEFT JOIN capture_starting_seq css ON css.capture_id = cr.capture_id
                WHERE (cr.is_personal_creator AND NOT COALESCE(cms.departed_personal, false))
                   OR (
                       cr.membership_epoch_id IS NOT NULL
                       AND NOT COALESCE(cms.departed_member, false)
                       AND (
                           (cr.parent_floor_seq = 0 AND cr.room_floor_seq = 0 AND cr.parent_floor_updated_at IS NULL AND cr.room_floor_updated_at IS NULL)
                           OR (
                               cr.parent_floor_updated_at IS NULL
                               AND cr.room_floor_updated_at IS NULL
                               AND NOT (
                                   COALESCE(cms.had_prior_departure, false)
                                   OR COALESCE(cre.had_prior_exit, false)
                                   OR COALESCE(cre.had_multi_add, false)
                               )
                           )
                           OR (
                               CASE
                                   WHEN cr.room_floor_seq > 0 THEN
                                       CASE
                                           WHEN css.starting_room_seq IS NOT NULL THEN css.starting_room_seq > cr.room_floor_seq
                                           ELSE cr.created_at >= GREATEST(
                                               cr.joined_at,
                                               COALESCE(cr.parent_floor_updated_at, cr.joined_at),
                                               COALESCE(cr.room_floor_updated_at, cr.joined_at),
                                               COALESCE(cre.rejoin_event_at, cr.joined_at)
                                           )
                                       END
                                   ELSE cr.created_at >= GREATEST(
                                       cr.joined_at,
                                       COALESCE(cr.parent_floor_updated_at, cr.joined_at),
                                       COALESCE(cr.room_floor_updated_at, cr.joined_at),
                                       COALESCE(cre.rejoin_event_at, cr.joined_at)
                                   )
                               END
                           )
                       )
                   )
            ),
            blocked_capture_docs AS (
                SELECT DISTINCT doc_ids.document_id
                FROM tenant_captures tc
                LEFT JOIN allowed_captures ac ON ac.capture_id = tc.capture_id
                CROSS JOIN LATERAL (
                    VALUES (tc.transcript_document_id), (tc.document_id), (tc.source_audio_document_id)
                ) AS doc_ids(document_id)
                WHERE ac.capture_id IS NULL
                  AND doc_ids.document_id IS NOT NULL
            ),
            wiki_pages AS (
                SELECT DISTINCT page.document_id
                FROM public.document_context_bindings page
                WHERE page.tenant_id = v_tenant_id
                  AND page.binding_kind = 'wiki_page'
            )
            SELECT d.id,
                   v_tenant_id,
                   v_actor_id,
                   v_actor_kind,
                   v_actor_display_name,
                   true,
                   (wp.document_id IS NULL) AND g.role_rank >= 2,
                   (wp.document_id IS NULL) AND g.role_rank >= 3,
                   true,
                   CASE
                       WHEN wp.document_id IS NOT NULL THEN 'viewer'
                       WHEN g.role_rank = 4 THEN 'owner'
                       WHEN g.role_rank = 3 THEN 'manager'
                       WHEN g.role_rank = 2 THEN 'editor'
                       ELSE 'viewer'
                   END,
                   CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                       'schema_version', 2,
                       'source_id', 'owner:' || d.id,
                       'source_version', 1,
                       'source_kind', 'owner',
                       'status', 'active',
                       'role', 'owner',
                       'grantor_actor_id', d.owner_actor_id,
                       'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                       'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                       'created_at', d.created_at,
                       'updated_at', d.updated_at
                   ))
                   ELSE '[]'::jsonb END
            FROM granted g
            JOIN public.documents d
              ON d.id = g.document_id
             AND d.tenant_id = v_tenant_id
             AND d.status = 'active'
            LEFT JOIN wiki_pages wp
              ON wp.document_id = d.id
            LEFT JOIN blocked_capture_docs bcd
              ON bcd.document_id = d.id
            WHERE bcd.document_id IS NULL;
        END IF;
    END IF;
END;
$$;
-- +goose StatementEnd

-- 8. Upgrade public.resolve_agent_document_access_v2 (preserving 100% of 01061
-- + adding effective rejoin timestamp floor fallback for voluntary rejoins).
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.resolve_agent_document_access_v2(
    p_agent_management_id text,
    p_document_id text
) RETURNS TABLE(
    tenant_id text,
    actor_id text,
    content_role text,
    can_read boolean,
    can_write boolean,
    can_comment boolean
)
    LANGUAGE sql STABLE
    AS $$
WITH principal AS MATERIALIZED (
    SELECT registration.tenant_id,
           registration.actor_id,
           registration.agent_type,
           registration.visibility_scope,
           registration.represented_human_actor_id,
           COALESCE(
               registration.user_artifact_owner_actor_id,
               registration.represented_human_actor_id,
               registration.created_by_actor_id
           ) AS owner_human_id
    FROM public.agent_registrations registration
    WHERE registration.agent_management_id = p_agent_management_id
      AND registration.status = 'active'
      AND NOT EXISTS (
          SELECT 1
          FROM public.enterprise_memberships em
          WHERE em.tenant_id = registration.tenant_id
            AND em.actor_id IN (
                registration.created_by_actor_id,
                registration.represented_human_actor_id,
                registration.user_artifact_owner_actor_id
            )
            AND em.status <> 'active'
      )
      AND NOT EXISTS (
          SELECT 1
          FROM public.actors owner_actor
          JOIN public.enterprise_memberships em
            ON em.tenant_id = owner_actor.tenant_id
           AND em.account_id = owner_actor.account_id
          WHERE owner_actor.tenant_id = registration.tenant_id
            AND owner_actor.id IN (
                registration.created_by_actor_id,
                registration.represented_human_actor_id,
                registration.user_artifact_owner_actor_id
            )
            AND owner_actor.account_id IS NOT NULL
            AND em.status <> 'active'
      )
      AND NOT EXISTS (
          SELECT 1
          FROM public.local_computers lc
          JOIN public.enterprise_memberships em
            ON em.tenant_id = lc.owner_tenant_id
           AND em.actor_id = lc.owner_actor_id
          WHERE lc.computer_id = registration.computer_id
            AND lc.owner_tenant_id = registration.tenant_id
            AND em.status <> 'active'
      )
      AND NOT EXISTS (
          SELECT 1
          FROM public.local_computers lc
          JOIN public.actors comp_owner
            ON comp_owner.tenant_id = lc.owner_tenant_id
           AND comp_owner.id = lc.owner_actor_id
          JOIN public.enterprise_memberships em
            ON em.tenant_id = comp_owner.tenant_id
           AND em.account_id = comp_owner.account_id
          WHERE lc.computer_id = registration.computer_id
            AND lc.owner_tenant_id = registration.tenant_id
            AND comp_owner.account_id IS NOT NULL
            AND em.status <> 'active'
      )
), target_doc AS MATERIALIZED (
    SELECT document.id,
           document.tenant_id,
           document.owner_actor_id,
           document.owner_actor_kind,
           principal.actor_id,
           principal.agent_type,
           principal.visibility_scope,
           principal.represented_human_actor_id,
           principal.owner_human_id
    FROM public.documents document
    JOIN principal
      ON principal.tenant_id = document.tenant_id
    WHERE document.id = p_document_id
      AND document.status = 'active'
), canceled_inbox_candidates AS MATERIALIZED (
    SELECT DISTINCT ari.source_message_id AS message_id
    FROM public.agent_runtime_inputs ari
    WHERE EXISTS (SELECT 1 FROM target_doc)
      AND ari.source_kind = 'inbox'
      AND ari.source_message_id IS NOT NULL
      AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
), withdrawn_message_ids AS MATERIALIZED (
    SELECT c.message_id
    FROM canceled_inbox_candidates c
    LEFT JOIN public.agent_runtime_inputs rem
      ON rem.source_kind = 'inbox'
     AND rem.source_message_id = c.message_id
     AND (rem.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
    WHERE rem.source_message_id IS NULL
), withdrawn_candidate_bindings AS MATERIALIZED (
    SELECT DISTINCT ON (b.id)
           b.id AS binding_id,
           b.tenant_id,
           b.room_id,
           b.document_id,
           b.role,
           b.access_epoch,
           b.updated_at AS binding_updated_at,
           td.owner_actor_kind,
           m.id AS message_id,
           m.created_at AS message_created_at
    FROM target_doc td
    JOIN withdrawn_message_ids wmi ON true
    JOIN public.messages m
      ON m.id = wmi.message_id
     AND m.tenant_id = td.tenant_id
     AND ((m.attachments <> '[]'::jsonb AND m.attachments @> jsonb_build_array(jsonb_build_object('document_id', td.id)))
          OR m.segments @> jsonb_build_array(jsonb_build_object('document_id', td.id)))
    JOIN public.rooms mr
      ON mr.id = m.room_id
     AND mr.tenant_id = m.tenant_id
    JOIN public.document_context_bindings b
      ON b.tenant_id = td.tenant_id
     AND b.document_id = td.id
     AND b.binding_kind = 'room'
     AND b.status = 'active'
     AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
    ORDER BY b.id, m.created_at ASC, m.id ASC
), withdrawn_upload_bindings AS MATERIALIZED (
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.rooms upload_room
      ON upload_room.tenant_id = wcb.tenant_id
     AND (upload_room.id = wcb.room_id OR upload_room.parent_room_id = wcb.room_id)
    JOIN public.room_events upload_evt
      ON upload_evt.tenant_id = wcb.tenant_id
     AND upload_evt.room_id = upload_room.id
     AND upload_evt.event_type = 'document.created'
     AND upload_evt.resource_id = wcb.document_id
), kept_withdrawn_bindings AS MATERIALIZED (
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.rooms sr
      ON sr.tenant_id = wcb.tenant_id
     AND (sr.id = wcb.room_id OR sr.parent_room_id = wcb.room_id)
    JOIN public.messages vm
      ON vm.tenant_id = wcb.tenant_id
     AND vm.room_id = sr.id
     AND vm.id <> wcb.message_id
     AND ((vm.attachments <> '[]'::jsonb AND vm.attachments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
          OR vm.segments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
    LEFT JOIN withdrawn_message_ids vm_w ON vm_w.message_id = vm.id
    WHERE vm_w.message_id IS NULL
    UNION
    SELECT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    WHERE wcb.role = 'viewer'
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.document_events de
      ON de.tenant_id = wcb.tenant_id
     AND de.document_id = wcb.document_id
     AND de.event_type = 'document.binding_updated'
     AND de.resource_kind = 'binding_context'
     AND de.resource_id LIKE ('room_standalone:' || wcb.room_id || '|%')
    LEFT JOIN public.document_events rev
      ON rev.tenant_id = de.tenant_id
     AND rev.document_id = de.document_id
     AND rev.sequence > de.sequence
     AND (rev.event_type = 'document.trashed'
          OR (rev.event_type = 'document.binding_updated'
              AND rev.resource_kind = 'binding_context'
              AND rev.resource_id LIKE ('room_removed:' || wcb.room_id || '|%')))
    WHERE rev.id IS NULL
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.document_events de
      ON de.tenant_id = wcb.tenant_id
     AND de.document_id = wcb.document_id
     AND de.event_type = 'document.created'
     AND de.occurred_at < wcb.message_created_at
    LEFT JOIN withdrawn_upload_bindings wub ON wub.binding_id = wcb.binding_id
    LEFT JOIN public.document_events msg_bind
      ON msg_bind.tenant_id = wcb.tenant_id
     AND msg_bind.document_id = wcb.document_id
     AND msg_bind.event_type = 'document.binding_updated'
     AND msg_bind.resource_kind = 'binding_context'
     AND msg_bind.resource_id LIKE ('room_message_attachment:' || wcb.room_id || '|%')
    LEFT JOIN public.document_events trashed_evt
      ON trashed_evt.tenant_id = wcb.tenant_id
     AND trashed_evt.document_id = wcb.document_id
     AND trashed_evt.event_type = 'document.trashed'
    WHERE (wcb.role = 'editor' OR wcb.owner_actor_kind = 'agent')
      AND wcb.access_epoch = 1
      AND wcb.binding_updated_at < wcb.message_created_at
      AND wub.binding_id IS NULL
      AND msg_bind.id IS NULL
      AND trashed_evt.id IS NULL
), suppressed_room_bindings AS MATERIALIZED (
    SELECT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    LEFT JOIN kept_withdrawn_bindings kb ON kb.binding_id = wcb.binding_id
    WHERE kb.binding_id IS NULL
), evaluated AS (
    SELECT document.tenant_id,
           document.actor_id,
           granted.role_rank,
           wiki_state.is_wiki_page,
           wiki_state.is_staging_generator
    FROM target_doc document
    CROSS JOIN LATERAL (
        SELECT GREATEST(
            CASE WHEN document.owner_actor_id = document.actor_id THEN 4 ELSE 0 END,
            CASE WHEN document.owner_human_id IS NOT NULL AND (
                document.owner_actor_id = document.owner_human_id
                OR (
                    document.owner_actor_kind = 'agent'
                    AND EXISTS (
                        SELECT 1 FROM public.agent_registrations owner_reg
                        WHERE owner_reg.actor_id = document.owner_actor_id
                          AND owner_reg.tenant_id = document.tenant_id
                          AND COALESCE(
                              owner_reg.user_artifact_owner_actor_id,
                              owner_reg.represented_human_actor_id,
                              owner_reg.created_by_actor_id
                          ) = document.owner_human_id
                    )
                )
            ) THEN 4 ELSE 0 END,
            COALESCE((
                SELECT MAX(CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
                FROM public.document_direct_collaborators collab
                WHERE collab.document_id = document.id
                  AND collab.tenant_id = document.tenant_id
                  AND collab.status = 'active'
                  AND (
                      collab.target_actor_id = document.actor_id
                      OR (document.owner_human_id IS NOT NULL AND collab.target_actor_id = document.owner_human_id)
                  )
            ), 0),
            COALESCE((
                SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
                FROM public.document_context_bindings binding
                LEFT JOIN suppressed_room_bindings srb ON srb.binding_id = binding.id
                JOIN public.rooms room
                  ON room.id = binding.room_id
                 AND room.tenant_id = binding.tenant_id
                 AND room.deleted_at IS NULL
                 AND room.deletion_started_at IS NULL
                JOIN public.rooms access_room
                  ON access_room.id = COALESCE(room.parent_room_id, room.id)
                 AND access_room.tenant_id = binding.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                JOIN public.active_room_members member
                  ON member.room_id = access_room.id
                 AND member.tenant_id = binding.tenant_id
                WHERE binding.document_id = document.id
                  AND binding.tenant_id = document.tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind = 'room'
                  AND srb.binding_id IS NULL
                  AND public.room_actor_participating(access_room.id, document.actor_id)
                  AND (
                      (
                          member.actor_id = document.actor_id
                          AND (
                              room.side_chat_kind <> 'btw'
                              OR (
                                  member.room_id = room.id
                                  AND (document.agent_type <> 'anotherme' OR room.owner_human_actor_id = document.represented_human_actor_id)
                              )
                          )
                          AND (
                              access_room.side_chat_kind <> 'btw'
                              OR document.agent_type <> 'anotherme'
                              OR access_room.owner_human_actor_id = document.represented_human_actor_id
                          )
                          AND (
                              document.agent_type <> 'anotherme'
                              OR (
                                  EXISTS (
                                      SELECT 1
                                      FROM public.active_room_members owner_member
                                      WHERE owner_member.room_id = access_room.id
                                        AND owner_member.tenant_id = binding.tenant_id
                                        AND owner_member.actor_id = document.represented_human_actor_id
                                  )
                                  AND public.room_actor_participating(access_room.id, document.represented_human_actor_id)
                              )
                          )
                          AND (
                              document.visibility_scope <> 'sponsor'
                              OR document.owner_human_id IS NULL
                              OR public.room_actor_participating(access_room.id, document.owner_human_id)
                          )
                      )
                      OR (
                          document.owner_human_id IS NOT NULL
                          AND member.actor_id = document.owner_human_id
                          AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = document.owner_human_id)
                          AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = document.owner_human_id)
                          AND public.room_actor_participating(access_room.id, document.owner_human_id)
                      )
                  )
            ), 0),
            COALESCE((
                SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
                FROM public.document_context_bindings binding
                JOIN public.work_items item
                  ON item.id = binding.work_item_id
                 AND item.tenant_id = binding.tenant_id
                WHERE binding.document_id = document.id
                  AND binding.tenant_id = document.tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind = 'task'
                  AND (
                      item.created_by_actor_id = document.actor_id
                      OR (document.owner_human_id IS NOT NULL AND item.created_by_actor_id = document.owner_human_id)
                      OR EXISTS (SELECT 1 FROM public.work_item_assignments assignment
                          WHERE assignment.work_item_id = item.id
                            AND assignment.tenant_id = item.tenant_id
                            AND (assignment.actor_id = document.actor_id
                                 OR (document.owner_human_id IS NOT NULL AND assignment.actor_id = document.owner_human_id)))
                      OR EXISTS (SELECT 1 FROM public.work_item_description_references reference
                          WHERE reference.work_item_id = item.id
                            AND reference.tenant_id = item.tenant_id
                            AND (reference.actor_id = document.actor_id
                                 OR (document.owner_human_id IS NOT NULL AND reference.actor_id = document.owner_human_id)))
                      OR EXISTS (SELECT 1 FROM public.work_item_comment_references reference
                          WHERE reference.work_item_id = item.id
                            AND reference.tenant_id = item.tenant_id
                            AND (reference.actor_id = document.actor_id
                                 OR (document.owner_human_id IS NOT NULL AND reference.actor_id = document.owner_human_id)))
                      OR EXISTS (SELECT 1 FROM public.work_item_access_grants grant_row
                          WHERE grant_row.work_item_id = item.id
                            AND grant_row.tenant_id = item.tenant_id
                            AND (grant_row.actor_id = document.actor_id
                                 OR (document.owner_human_id IS NOT NULL AND grant_row.actor_id = document.owner_human_id)))
                      OR EXISTS (SELECT 1 FROM public.task_execution_participants participant
                          WHERE participant.task_id = item.id
                            AND participant.tenant_id = item.tenant_id
                            AND participant.generation = item.task_execution_generation
                            AND participant.actor_id = document.actor_id)
                  )
            ), 0),
            COALESCE((
                SELECT MAX(CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END)
                FROM public.document_context_bindings binding
                JOIN public.personal_wikis wiki
                  ON wiki.id = binding.wiki_id
                 AND wiki.tenant_id = binding.tenant_id
                 AND wiki.deleted_at IS NULL
                 AND document.owner_human_id IS NOT NULL
                 AND wiki.owner_actor_id = document.owner_human_id
                WHERE binding.document_id = document.id
                  AND binding.tenant_id = document.tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind IN ('wiki_source', 'wiki_page')
            ), 0)
        ) AS role_rank
    ) granted
    CROSS JOIN LATERAL (
        SELECT EXISTS (
            SELECT 1 FROM public.document_context_bindings page
            WHERE page.document_id = document.id
              AND page.tenant_id = document.tenant_id
              AND page.binding_kind = 'wiki_page'
        ) AS is_wiki_page,
        EXISTS (
            SELECT 1 FROM public.document_context_bindings binding
            JOIN public.document_wiki_refreshes refresh
              ON refresh.wiki_id = binding.wiki_id
             AND refresh.tenant_id = binding.tenant_id
             AND refresh.generator_agent_actor_id = document.actor_id
             AND refresh.status = 'staging'
            JOIN public.personal_wikis wiki
              ON wiki.id = binding.wiki_id
             AND wiki.tenant_id = binding.tenant_id
             AND wiki.deleted_at IS NULL
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'wiki_page'
              AND binding.role <> 'viewer'
        ) AS is_staging_generator
    ) wiki_state
    WHERE (granted.role_rank > 0 OR wiki_state.is_staging_generator)
      AND NOT EXISTS (
          SELECT 1
          FROM (
              SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
              FROM public.capture_sessions cap
              WHERE cap.transcript_document_id = document.id
                AND cap.tenant_id = document.tenant_id
              UNION
              SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
              FROM public.capture_sessions cap
              WHERE cap.document_id = document.id
                AND cap.tenant_id = document.tenant_id
              UNION
              SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
              FROM public.capture_sessions cap
              WHERE cap.source_audio_document_id = document.id
                AND cap.tenant_id = document.tenant_id
          ) cap
          WHERE NOT (
              cap.hidden_at IS NULL
              AND EXISTS (
                  SELECT 1
                  FROM public.rooms cap_room
                  JOIN public.rooms cap_access_room
                    ON cap_access_room.id = COALESCE(cap_room.parent_room_id, cap_room.id)
                   AND cap_access_room.tenant_id = cap_room.tenant_id
                   AND cap_access_room.parent_room_id IS NULL
                   AND cap_access_room.deleted_at IS NULL
                   AND cap_access_room.deletion_started_at IS NULL
                  WHERE cap_room.id = cap.room_id
                    AND cap_room.tenant_id = cap.tenant_id
                    AND cap_room.deleted_at IS NULL
                    AND cap_room.deletion_started_at IS NULL
                    AND (
                        (
                            document.agent_type <> 'anotherme'
                            AND EXISTS (
                                SELECT 1
                                FROM public.active_room_members agent_mem
                                WHERE agent_mem.tenant_id = cap.tenant_id
                                  AND agent_mem.room_id = cap_access_room.id
                                  AND agent_mem.actor_id = document.actor_id
                            )
                            AND public.room_actor_participating(cap_access_room.id, document.actor_id)
                            AND (
                                cap_room.side_chat_kind <> 'btw'
                                OR cap_access_room.id = cap_room.id
                            )
                            AND (
                                document.visibility_scope <> 'sponsor'
                                OR document.owner_human_id IS NULL
                                OR public.room_actor_participating(cap_access_room.id, document.owner_human_id)
                            )
                        )
                        OR (
                            document.owner_human_id IS NOT NULL
                            AND (cap_room.side_chat_kind <> 'btw' OR cap_room.owner_human_actor_id = document.owner_human_id)
                            AND (cap_access_room.side_chat_kind <> 'btw' OR cap_access_room.owner_human_actor_id = document.owner_human_id)
                            AND (
                                (
                                    cap.created_by_actor_id = document.owner_human_id
                                    AND (
                                        cap_access_room.direct_human_actor_id = document.owner_human_id
                                        OR cap_access_room.channel_human_actor_id = document.owner_human_id
                                        OR (
                                            cap_access_room.side_chat_kind = 'btw'
                                            AND cap_access_room.owner_human_actor_id = document.owner_human_id
                                        )
                                    )
                                    AND NOT EXISTS (
                                        SELECT 1
                                        FROM public.room_member_states departed_personal
                                        WHERE departed_personal.room_id = cap_access_room.id
                                          AND departed_personal.actor_id = document.owner_human_id
                                          AND departed_personal.left_at IS NOT NULL
                                          AND NOT EXISTS (
                                              SELECT 1
                                              FROM public.room_members active_personal
                                              WHERE active_personal.tenant_id = cap.tenant_id
                                                AND active_personal.room_id = cap_access_room.id
                                                AND active_personal.actor_id = document.owner_human_id
                                                AND active_personal.membership_epoch_id <> departed_personal.participation_epoch_id
                                          )
                                    )
                                )
                                OR EXISTS (
                                    SELECT 1
                                    FROM public.room_members membership
                                    LEFT JOIN public.room_membership_event_floors parent_floor
                                      ON parent_floor.membership_epoch_id = membership.membership_epoch_id
                                     AND parent_floor.room_id = cap_access_room.id
                                    LEFT JOIN public.room_membership_event_floors room_floor
                                      ON room_floor.membership_epoch_id = membership.membership_epoch_id
                                     AND room_floor.room_id = cap_room.id
                                    WHERE membership.tenant_id = cap.tenant_id
                                      AND membership.room_id = cap_access_room.id
                                      AND membership.actor_id = document.owner_human_id
                                      AND NOT EXISTS (
                                          SELECT 1
                                          FROM public.room_member_states departed
                                          WHERE departed.room_id = membership.room_id
                                            AND departed.actor_id = membership.actor_id
                                            AND departed.participation_epoch_id = membership.membership_epoch_id
                                            AND departed.left_at IS NOT NULL
                                      )
                                      AND (
                                          (
                                              COALESCE(parent_floor.floor_room_seq, 0::bigint) = 0
                                              AND COALESCE(room_floor.floor_room_seq, 0::bigint) = 0
                                              AND parent_floor.updated_at IS NULL
                                              AND room_floor.updated_at IS NULL
                                          )
                                          OR (
                                              parent_floor.updated_at IS NULL
                                              AND room_floor.updated_at IS NULL
                                              AND NOT EXISTS (
                                                  SELECT 1
                                                  FROM public.room_member_states prior_departure
                                                  WHERE prior_departure.room_id = membership.room_id
                                                    AND prior_departure.actor_id = membership.actor_id
                                                    AND prior_departure.left_at IS NOT NULL
                                                    AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                                              )
                                              AND NOT EXISTS (
                                                  SELECT 1
                                                  FROM public.room_events prior_removed
                                                  WHERE prior_removed.room_id = membership.room_id
                                                    AND prior_removed.tenant_id = membership.tenant_id
                                                    AND prior_removed.event_type = 'room.member.removed'
                                                    AND prior_removed.resource_id = membership.actor_id
                                                    AND prior_removed.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                              )
                                              AND NOT EXISTS (
                                                  SELECT 1
                                                  FROM public.room_events prior_left
                                                  WHERE prior_left.room_id = membership.room_id
                                                    AND prior_left.tenant_id = membership.tenant_id
                                                    AND prior_left.event_type = 'room.participation.changed'
                                                    AND prior_left.resource_id = membership.actor_id
                                                    AND prior_left.payload ->> 'status' = 'left'
                                                    AND prior_left.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                              )
                                              AND NOT EXISTS (
                                                  SELECT 1
                                                  FROM public.room_events prior_added
                                                  WHERE prior_added.room_id = membership.room_id
                                                    AND prior_added.tenant_id = membership.tenant_id
                                                    AND prior_added.event_type = 'room.member.added'
                                                    AND prior_added.resource_id = membership.actor_id
                                                  OFFSET 1
                                                  LIMIT 1
                                              )
                                          )
                                          OR (
                                              CASE
                                                  WHEN COALESCE(room_floor.floor_room_seq, 0::bigint) > 0 THEN
                                                      COALESCE(
                                                          (
                                                              SELECT cap_ev.room_seq > COALESCE(room_floor.floor_room_seq, 0::bigint)
                                                              FROM public.room_events cap_ev
                                                              WHERE cap_ev.room_id = cap.room_id
                                                                AND cap_ev.tenant_id = cap.tenant_id
                                                                AND cap_ev.event_type = 'capture.session.changed'
                                                                AND cap_ev.payload ->> 'status' = 'starting'
                                                                AND cap_ev.resource_id = cap.id
                                                              ORDER BY cap_ev.room_seq ASC
                                                              LIMIT 1
                                                          ),
                                                          cap.created_at >= GREATEST(
                                                              membership.joined_at,
                                                              COALESCE(parent_floor.updated_at, membership.joined_at),
                                                              COALESCE(room_floor.updated_at, membership.joined_at),
                                                              COALESCE(
                                                                  (
                                                                      SELECT MAX(rejoin_ev.occurred_at)
                                                                      FROM public.room_events rejoin_ev
                                                                      WHERE rejoin_ev.room_id = membership.room_id
                                                                        AND rejoin_ev.tenant_id = membership.tenant_id
                                                                        AND rejoin_ev.resource_id = membership.actor_id
                                                                        AND rejoin_ev.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                                                        AND (
                                                                            (rejoin_ev.event_type = 'room.participation.changed'::text
                                                                             AND rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text))
                                                                            OR rejoin_ev.event_type = 'room.member.removed'::text
                                                                            OR rejoin_ev.event_type = 'room.member.added'::text
                                                                        )
                                                                  ),
                                                                  membership.joined_at
                                                              )
                                                          )
                                                      )
                                                  ELSE
                                                      cap.created_at >= GREATEST(
                                                          membership.joined_at,
                                                          COALESCE(parent_floor.updated_at, membership.joined_at),
                                                          COALESCE(room_floor.updated_at, membership.joined_at),
                                                          COALESCE(
                                                              (
                                                                  SELECT MAX(rejoin_ev.occurred_at)
                                                                  FROM public.room_events rejoin_ev
                                                                  WHERE rejoin_ev.room_id = membership.room_id
                                                                    AND rejoin_ev.tenant_id = membership.tenant_id
                                                                    AND rejoin_ev.resource_id = membership.actor_id
                                                                    AND rejoin_ev.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                                                    AND (
                                                                        (rejoin_ev.event_type = 'room.participation.changed'::text
                                                                         AND rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text))
                                                                        OR rejoin_ev.event_type = 'room.member.removed'::text
                                                                        OR rejoin_ev.event_type = 'room.member.added'::text
                                                                    )
                                                              ),
                                                              membership.joined_at
                                                          )
                                                      )
                                              END
                                          )
                                      )
                                )
                            )
                        )
                    )
              )
          )
      )
), resolved AS (
    SELECT evaluated.tenant_id,
           evaluated.actor_id,
           CASE
               WHEN evaluated.is_wiki_page AND evaluated.is_staging_generator THEN 'editor'
               WHEN evaluated.is_wiki_page THEN 'viewer'
               WHEN evaluated.role_rank = 4 THEN 'owner'
               WHEN evaluated.role_rank = 3 THEN 'manager'
               WHEN evaluated.role_rank = 2 THEN 'editor'
               ELSE 'viewer'
           END AS role
    FROM evaluated
)
SELECT resolved.tenant_id,
       resolved.actor_id,
       resolved.role,
       true,
       resolved.role <> 'viewer',
       true
FROM resolved
$$;
-- +goose StatementEnd

-- 9. Align memory_source.human_can_read_document enterprise status check with
-- 01061 (status <> 'active').
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION memory_source.human_can_read_document(p_actor_id text, p_tenant_id text, p_document_id text) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
SELECT EXISTS (
    SELECT 1
    FROM public.actors principal
    CROSS JOIN LATERAL public.resolve_human_document_access_v2(principal.account_id, p_document_id) access
    WHERE principal.id = p_actor_id
      AND principal.tenant_id = p_tenant_id
      AND principal.kind = 'human'
      AND principal.account_id IS NOT NULL
      AND access.tenant_id = p_tenant_id
      AND access.can_read
      AND NOT EXISTS (
          SELECT 1
          FROM public.enterprise_memberships em
          WHERE em.tenant_id = principal.tenant_id
            AND em.actor_id = principal.id
            AND em.status <> 'active'
      )
      AND NOT EXISTS (
          SELECT 1
          FROM public.enterprise_memberships em
          WHERE em.tenant_id = principal.tenant_id
            AND em.account_id = principal.account_id
            AND em.status <> 'active'
      )
)
$$;
-- +goose StatementEnd

-- 10. Harden memory_source.personal_documents: exclude non-active enterprise
-- members (including actor_id IS NULL) and enforce human_can_read_document /
-- capture isolation on every candidate document.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION memory_source.personal_documents(p_tenant_id text, p_owner_actor_id text) RETURNS TABLE(folder_path text, origin_kind text, document_id text, text_source_kind text, text_source_id text, title text, filename text, media_type text, markdown_sha256 text, created_at timestamp with time zone)
    LANGUAGE sql STABLE
    AS $$
WITH RECURSIVE active_owner AS (
    SELECT owner.id, owner.tenant_id
    FROM public.actors owner
    WHERE owner.id = p_owner_actor_id
      AND owner.tenant_id = p_tenant_id
      AND owner.kind = 'human'::text
      AND NOT EXISTS (
          SELECT 1
          FROM public.enterprise_memberships em
          WHERE em.tenant_id = owner.tenant_id
            AND em.actor_id = owner.id
            AND em.status <> 'active'::text
      )
      AND NOT EXISTS (
          SELECT 1
          FROM public.enterprise_memberships em
          WHERE em.tenant_id = owner.tenant_id
            AND owner.account_id IS NOT NULL
            AND em.account_id = owner.account_id
            AND em.status <> 'active'::text
      )
), tree AS (
    SELECT placement.id, placement.parent_id, placement.node_kind,
        placement.name, placement.document_id,
        CASE WHEN placement.node_kind = 'folder' THEN placement.name ELSE '' END AS folder_path
    FROM active_owner owner
    JOIN document_placements placement
      ON placement.tenant_id = owner.tenant_id
     AND placement.owner_human_actor_id = owner.id
    WHERE placement.scope_kind = 'personal'
      AND placement.parent_id IS NULL
      AND placement.deleted_at IS NULL
    UNION ALL
    SELECT child.id, child.parent_id, child.node_kind, child.name,
        child.document_id,
        CASE WHEN child.node_kind = 'folder'
            THEN concat_ws('/', nullif(tree.folder_path, ''), child.name)
            ELSE tree.folder_path END
    FROM document_placements child
    JOIN tree ON tree.id = child.parent_id
    WHERE child.tenant_id = p_tenant_id
      AND child.owner_human_actor_id = p_owner_actor_id
      AND child.scope_kind = 'personal'
      AND child.deleted_at IS NULL
), candidates AS (
    SELECT tree.document_id, tree.folder_path, 'my_pages'::text AS origin_kind
    FROM tree
    WHERE tree.node_kind = 'document'
    UNION ALL
    SELECT item.document_id,
        CASE WHEN item.source_key LIKE 'dev:%' THEN split_part(item.source_key, ':', 2) ELSE '' END,
        CASE WHEN item.source_key LIKE 'dev:%' THEN 'my_pages'::text ELSE 'mail'::text END
    FROM active_owner owner
    JOIN wiki_source_items item
      ON item.tenant_id = owner.tenant_id
     AND item.owner_actor_id = owner.id
    JOIN document_context_bindings binding
      ON binding.document_id = item.document_id
     AND binding.tenant_id = item.tenant_id
     AND binding.binding_kind = 'wiki_source'
     AND binding.status = 'active'
    JOIN personal_wikis wiki
      ON wiki.id = binding.wiki_id
     AND wiki.tenant_id = item.tenant_id
     AND wiki.owner_actor_id = item.owner_actor_id
     AND wiki.deleted_at IS NULL
), current_documents AS (
    SELECT DISTINCT ON (candidates.document_id)
        candidates.document_id, candidates.folder_path, candidates.origin_kind
    FROM candidates
    ORDER BY candidates.document_id, candidates.origin_kind, candidates.folder_path
)
SELECT current_documents.folder_path,
    current_documents.origin_kind,
    document.id,
    text.source_kind,
    text.source_id,
    document.title,
    coalesce(version.filename, document.title),
    coalesce(version.media_type, 'text/markdown'),
    text.markdown_sha256,
    coalesce(version.created_at, text.updated_at)
FROM current_documents
JOIN documents document
  ON document.id = current_documents.document_id
 AND document.tenant_id = p_tenant_id
 AND document.status = 'active'
JOIN document_texts text
  ON text.document_id = document.id
 AND text.status = 'ready'
LEFT JOIN document_versions version
  ON text.source_kind = 'file_version'
 AND version.id = text.source_id
 AND version.document_id = document.id
WHERE NOT EXISTS (
    SELECT 1 FROM document_context_bindings page
    WHERE page.document_id = document.id AND page.tenant_id = document.tenant_id
      AND page.binding_kind = 'wiki_page')
  AND (text.source_kind = 'native_body'
       OR EXISTS (SELECT 1 FROM document_text_heads head
                  WHERE head.id = document.id AND head.tenant_id = document.tenant_id))
  AND public.source_rejection_reason(document.native_import_status,
        version.filename, version.representation_format, text.source_kind,
        version.media_type, text.status,
        octet_length(text.markdown)::bigint, text.longest_line_bytes) IS NULL
  AND memory_source.human_can_read_document(p_owner_actor_id, p_tenant_id, document.id)
ORDER BY current_documents.folder_path, document.id
$$;
-- +goose StatementEnd

-- 11. Harden memory_source.personal_document_markdown with active enterprise
-- membership short-circuit and human_can_read_document defense-in-depth.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION memory_source.personal_document_markdown(p_tenant_id text, p_owner_actor_id text, p_document_ids text[]) RETURNS TABLE(document_id text, markdown_sha256 text, markdown text)
    LANGUAGE sql STABLE
    AS $$
SELECT personal.document_id, text.markdown_sha256, text.markdown
FROM public.actors owner
CROSS JOIN LATERAL memory_source.personal_documents(p_tenant_id, p_owner_actor_id) personal
JOIN public.document_texts text
  ON text.document_id = personal.document_id
 AND text.status = 'ready'
 AND text.markdown_sha256 = personal.markdown_sha256
WHERE owner.id = p_owner_actor_id
  AND owner.tenant_id = p_tenant_id
  AND owner.kind = 'human'::text
  AND NOT EXISTS (
      SELECT 1
      FROM public.enterprise_memberships em
      WHERE em.tenant_id = owner.tenant_id
        AND em.actor_id = owner.id
        AND em.status <> 'active'::text
  )
  AND NOT EXISTS (
      SELECT 1
      FROM public.enterprise_memberships em
      WHERE em.tenant_id = owner.tenant_id
        AND owner.account_id IS NOT NULL
        AND em.account_id = owner.account_id
        AND em.status <> 'active'::text
  )
  AND personal.document_id = ANY(p_document_ids)
  AND memory_source.human_can_read_document(p_owner_actor_id, p_tenant_id, personal.document_id)
$$;
-- +goose StatementEnd

-- 12. Harden memory_source.proactive_exchanges: exclude non-active enterprise
-- members, deleted/deleting/memory_excluded rooms & root ancestors, depth >= 2
-- grandchild threads, removed/departed humans, and messages below rejoin floor.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION memory_source.proactive_exchanges(p_tenant_id text, p_owner_actor_id text, p_before timestamp with time zone) RETURNS TABLE(message_id text, source text, output_body text, output_at timestamp with time zone, "position" integer, author text, author_kind text, body text, at timestamp with time zone)
    LANGUAGE sql STABLE
    AS $$
WITH active_owner AS MATERIALIZED (
    SELECT owner.id, owner.tenant_id
    FROM public.actors owner
    WHERE owner.id = p_owner_actor_id
      AND owner.tenant_id = p_tenant_id
      AND owner.kind = 'human'::text
      AND NOT EXISTS (
          SELECT 1
          FROM public.enterprise_memberships em
          WHERE em.tenant_id = owner.tenant_id
            AND em.actor_id = owner.id
            AND em.status <> 'active'::text
      )
      AND NOT EXISTS (
          SELECT 1
          FROM public.enterprise_memberships em
          WHERE em.tenant_id = owner.tenant_id
            AND owner.account_id IS NOT NULL
            AND em.account_id = owner.account_id
            AND em.status <> 'active'::text
      )
),
authorized_outputs AS MATERIALIZED (
    SELECT output.message_id,
           output.tenant_id,
           output.room_id,
           output.source,
           output.created_at AS output_created_at,
           first_message.body AS output_body,
           first_message.created_at AS output_at,
           first_message.room_seq AS first_room_seq,
           COALESCE(room_floor.floor_room_seq, 0::bigint) AS room_floor_seq,
           (
               NOT (
                   COALESCE(parent_floor.floor_room_seq, 0::bigint) = 0
                   AND COALESCE(room_floor.floor_room_seq, 0::bigint) = 0
                   AND parent_floor.updated_at IS NULL
                   AND room_floor.updated_at IS NULL
               )
               AND NOT (
                   parent_floor.updated_at IS NULL
                   AND room_floor.updated_at IS NULL
                   AND NOT EXISTS (
                       SELECT 1
                       FROM public.room_member_states prior_departure
                       WHERE prior_departure.room_id = membership.room_id
                         AND prior_departure.actor_id = membership.actor_id
                         AND prior_departure.left_at IS NOT NULL
                         AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                   )
                   AND NOT EXISTS (
                       SELECT 1
                       FROM public.room_events prior_removed
                       WHERE prior_removed.room_id = membership.room_id
                         AND prior_removed.tenant_id = membership.tenant_id
                         AND prior_removed.event_type = 'room.member.removed'::text
                         AND prior_removed.resource_id = membership.actor_id
                         AND prior_removed.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                   )
                   AND NOT EXISTS (
                       SELECT 1
                       FROM public.room_events prior_left
                       WHERE prior_left.room_id = membership.room_id
                         AND prior_left.tenant_id = membership.tenant_id
                         AND prior_left.event_type = 'room.participation.changed'::text
                         AND prior_left.resource_id = membership.actor_id
                         AND prior_left.payload ->> 'status'::text = 'left'::text
                         AND prior_left.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                   )
                   AND NOT EXISTS (
                       SELECT 1
                       FROM public.room_events prior_added
                       WHERE prior_added.room_id = membership.room_id
                         AND prior_added.tenant_id = membership.tenant_id
                         AND prior_added.event_type = 'room.member.added'::text
                         AND prior_added.resource_id = membership.actor_id
                       OFFSET 1
                       LIMIT 1
                   )
               )
           ) AS rejoin_floor_active,
           GREATEST(
               membership.joined_at,
               COALESCE(parent_floor.updated_at, membership.joined_at),
               COALESCE(room_floor.updated_at, membership.joined_at),
               COALESCE(
                   (
                       SELECT MAX(rejoin_ev.occurred_at)
                       FROM public.room_events rejoin_ev
                       WHERE rejoin_ev.room_id = membership.room_id
                         AND rejoin_ev.tenant_id = membership.tenant_id
                         AND rejoin_ev.resource_id = membership.actor_id
                         AND rejoin_ev.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                         AND (
                             (rejoin_ev.event_type = 'room.participation.changed'::text
                              AND rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text))
                             OR rejoin_ev.event_type = 'room.member.removed'::text
                             OR rejoin_ev.event_type = 'room.member.added'::text
                         )
                   ),
                   membership.joined_at
               )
           ) AS effective_rejoin_at
    FROM active_owner owner
    JOIN public.proactive_outputs output
      ON output.tenant_id = owner.tenant_id
     AND output.owner_actor_id = owner.id
     AND output.created_at < p_before
    JOIN public.messages first_message
      ON first_message.id = output.message_id
     AND first_message.tenant_id = output.tenant_id
     AND first_message.room_id = output.room_id
    JOIN public.rooms room
      ON room.id = output.room_id
     AND room.tenant_id = output.tenant_id
     AND room.deleted_at IS NULL
     AND room.deletion_started_at IS NULL
     AND (NOT room.memory_excluded)
     AND (room.side_chat_kind <> 'btw'::text OR room.owner_human_actor_id = owner.id)
    JOIN public.rooms access_room
      ON access_room.id = COALESCE(room.parent_room_id, room.id)
     AND access_room.tenant_id = room.tenant_id
     AND access_room.parent_room_id IS NULL
     AND access_room.deleted_at IS NULL
     AND access_room.deletion_started_at IS NULL
     AND (NOT access_room.memory_excluded)
     AND (access_room.side_chat_kind <> 'btw'::text OR access_room.owner_human_actor_id = owner.id)
    JOIN public.room_members membership
      ON membership.tenant_id = output.tenant_id
     AND membership.room_id = access_room.id
     AND membership.actor_id = owner.id
    LEFT JOIN public.room_membership_event_floors parent_floor
      ON parent_floor.membership_epoch_id = membership.membership_epoch_id
     AND parent_floor.room_id = access_room.id
    LEFT JOIN public.room_membership_event_floors room_floor
      ON room_floor.membership_epoch_id = membership.membership_epoch_id
     AND room_floor.room_id = room.id
    WHERE NOT EXISTS (
        SELECT 1
        FROM public.room_member_states departed
        WHERE departed.room_id = membership.room_id
          AND departed.actor_id = membership.actor_id
          AND departed.participation_epoch_id = membership.membership_epoch_id
          AND departed.left_at IS NOT NULL
    )
),
visible_outputs AS (
    SELECT ao.*
    FROM authorized_outputs ao
    WHERE NOT ao.rejoin_floor_active
       OR (
           CASE
               WHEN ao.room_floor_seq > 0 AND ao.first_room_seq IS NOT NULL THEN
                   ao.first_room_seq > ao.room_floor_seq
               WHEN ao.room_floor_seq > 0 THEN
                   COALESCE(
                       (
                           SELECT msg_ev.room_seq > ao.room_floor_seq
                           FROM public.room_events msg_ev
                           WHERE msg_ev.room_id = ao.room_id
                             AND msg_ev.tenant_id = ao.tenant_id
                             AND msg_ev.event_type = 'message.created'::text
                             AND msg_ev.resource_id = ao.message_id
                           ORDER BY msg_ev.room_seq ASC
                           LIMIT 1
                       ),
                       ao.output_at >= ao.effective_rejoin_at
                   )
               ELSE
                   ao.output_at >= ao.effective_rejoin_at
           END
       )
)
SELECT output.message_id, output.source, output.output_body,
    output.output_at,
    coalesce(later.position, 0)::int,
    coalesce(later.author, ''),
    coalesce(later.author_kind, ''),
    coalesce(later.body, ''),
    later.created_at
FROM visible_outputs output
LEFT JOIN LATERAL (
    SELECT row_number() OVER (ORDER BY next_message.created_at, next_message.id)::int AS position,
        author.display_name AS author, author.kind AS author_kind, next_message.body,
        next_message.created_at
    FROM public.messages next_message
    JOIN public.actors author
      ON author.id = next_message.author_actor_id
     AND author.tenant_id = next_message.tenant_id
    WHERE next_message.room_id = output.room_id
      AND next_message.tenant_id = output.tenant_id
      AND next_message.message_kind = 'conversation'::text
      AND (next_message.created_at, next_message.id) > (output.output_at, output.message_id)
      AND (
          NOT output.rejoin_floor_active
          OR (
              CASE
                  WHEN output.room_floor_seq > 0 AND next_message.room_seq IS NOT NULL THEN
                      next_message.room_seq > output.room_floor_seq
                  WHEN output.room_floor_seq > 0 THEN
                      COALESCE(
                          (
                              SELECT msg_ev.room_seq > output.room_floor_seq
                              FROM public.room_events msg_ev
                              WHERE msg_ev.room_id = next_message.room_id
                                AND msg_ev.tenant_id = next_message.tenant_id
                                AND msg_ev.event_type = 'message.created'::text
                                AND msg_ev.resource_id = next_message.id
                              ORDER BY msg_ev.room_seq ASC
                              LIMIT 1
                          ),
                          next_message.created_at >= output.effective_rejoin_at
                      )
                  ELSE
                      next_message.created_at >= output.effective_rejoin_at
              END
          )
      )
    ORDER BY next_message.created_at, next_message.id
    LIMIT 20
) later ON true
ORDER BY output.output_created_at, output.message_id, later.position
$$;
-- +goose StatementEnd

-- +goose Down
-- Restore exact 01061 / 01060 / 00966 / 00965 / 00852 definitions so
-- Up(01062) -> Down(01061) -> Up(01062) is 100% lossless.

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION memory_source.proactive_exchanges(p_tenant_id text, p_owner_actor_id text, p_before timestamp with time zone) RETURNS TABLE(message_id text, source text, output_body text, output_at timestamp with time zone, "position" integer, author text, author_kind text, body text, at timestamp with time zone)
    LANGUAGE sql STABLE
    AS $$
SELECT output.message_id, output.source, first_message.body,
    first_message.created_at,
    coalesce(later.position, 0)::int,
    coalesce(later.author, ''),
    coalesce(later.author_kind, ''),
    coalesce(later.body, ''),
    later.created_at
FROM proactive_outputs output
JOIN messages first_message ON first_message.id = output.message_id
LEFT JOIN LATERAL (
    SELECT row_number() OVER (ORDER BY next_message.created_at, next_message.id)::int AS position,
        author.display_name AS author, author.kind AS author_kind, next_message.body,
        next_message.created_at
    FROM messages next_message
    JOIN actors author ON author.id = next_message.author_actor_id AND author.tenant_id = next_message.tenant_id
    WHERE next_message.room_id = output.room_id
      AND next_message.tenant_id = output.tenant_id
      AND next_message.message_kind = 'conversation'
      AND (next_message.created_at, next_message.id) > (first_message.created_at, first_message.id)
    ORDER BY next_message.created_at, next_message.id
    LIMIT 20
) later ON true
WHERE output.tenant_id = p_tenant_id AND output.owner_actor_id = p_owner_actor_id
  AND output.created_at < p_before
ORDER BY output.created_at, output.message_id, later.position
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION memory_source.personal_document_markdown(p_tenant_id text, p_owner_actor_id text, p_document_ids text[]) RETURNS TABLE(document_id text, markdown_sha256 text, markdown text)
    LANGUAGE sql STABLE
    AS $$
SELECT personal.document_id, text.markdown_sha256, text.markdown
FROM memory_source.personal_documents(p_tenant_id, p_owner_actor_id) personal
JOIN document_texts text
  ON text.document_id = personal.document_id
 AND text.status = 'ready'
 AND text.markdown_sha256 = personal.markdown_sha256
WHERE personal.document_id = ANY(p_document_ids)
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION memory_source.personal_documents(p_tenant_id text, p_owner_actor_id text) RETURNS TABLE(folder_path text, origin_kind text, document_id text, text_source_kind text, text_source_id text, title text, filename text, media_type text, markdown_sha256 text, created_at timestamp with time zone)
    LANGUAGE sql STABLE
    AS $$
WITH RECURSIVE tree AS (
    SELECT placement.id, placement.parent_id, placement.node_kind,
        placement.name, placement.document_id,
        CASE WHEN placement.node_kind = 'folder' THEN placement.name ELSE '' END AS folder_path
    FROM document_placements placement
    WHERE placement.tenant_id = p_tenant_id
      AND placement.owner_human_actor_id = p_owner_actor_id
      AND placement.scope_kind = 'personal'
      AND placement.parent_id IS NULL
      AND placement.deleted_at IS NULL
    UNION ALL
    SELECT child.id, child.parent_id, child.node_kind, child.name,
        child.document_id,
        CASE WHEN child.node_kind = 'folder'
            THEN concat_ws('/', nullif(tree.folder_path, ''), child.name)
            ELSE tree.folder_path END
    FROM document_placements child
    JOIN tree ON tree.id = child.parent_id
    WHERE child.tenant_id = p_tenant_id
      AND child.owner_human_actor_id = p_owner_actor_id
      AND child.scope_kind = 'personal'
      AND child.deleted_at IS NULL
), candidates AS (
    SELECT tree.document_id, tree.folder_path, 'my_pages'::text AS origin_kind
    FROM tree
    WHERE tree.node_kind = 'document'
    UNION ALL
    SELECT item.document_id,
        CASE WHEN item.source_key LIKE 'dev:%' THEN split_part(item.source_key, ':', 2) ELSE '' END,
        CASE WHEN item.source_key LIKE 'dev:%' THEN 'my_pages'::text ELSE 'mail'::text END
    FROM wiki_source_items item
    JOIN document_context_bindings binding
      ON binding.document_id = item.document_id
     AND binding.tenant_id = item.tenant_id
     AND binding.binding_kind = 'wiki_source'
     AND binding.status = 'active'
    JOIN personal_wikis wiki
      ON wiki.id = binding.wiki_id
     AND wiki.tenant_id = item.tenant_id
     AND wiki.owner_actor_id = item.owner_actor_id
     AND wiki.deleted_at IS NULL
    WHERE item.tenant_id = p_tenant_id
      AND item.owner_actor_id = p_owner_actor_id
), current_documents AS (
    SELECT DISTINCT ON (candidates.document_id)
        candidates.document_id, candidates.folder_path, candidates.origin_kind
    FROM candidates
    ORDER BY candidates.document_id, candidates.origin_kind, candidates.folder_path
)
SELECT current_documents.folder_path,
    current_documents.origin_kind,
    document.id,
    text.source_kind,
    text.source_id,
    document.title,
    coalesce(version.filename, document.title),
    coalesce(version.media_type, 'text/markdown'),
    text.markdown_sha256,
    coalesce(version.created_at, text.updated_at)
FROM current_documents
JOIN documents document
  ON document.id = current_documents.document_id
 AND document.tenant_id = p_tenant_id
 AND document.status = 'active'
JOIN document_texts text
  ON text.document_id = document.id
 AND text.status = 'ready'
LEFT JOIN document_versions version
  ON text.source_kind = 'file_version'
 AND version.id = text.source_id
 AND version.document_id = document.id
WHERE NOT EXISTS (
    SELECT 1 FROM document_context_bindings page
    WHERE page.document_id = document.id AND page.tenant_id = document.tenant_id
      AND page.binding_kind = 'wiki_page')
  AND (text.source_kind = 'native_body'
       OR EXISTS (SELECT 1 FROM document_text_heads head
                  WHERE head.id = document.id AND head.tenant_id = document.tenant_id))
  AND public.source_rejection_reason(document.native_import_status,
        version.filename, version.representation_format, text.source_kind,
        version.media_type, text.status,
        octet_length(text.markdown)::bigint, text.longest_line_bytes) IS NULL
ORDER BY current_documents.folder_path, document.id
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION memory_source.human_can_read_document(p_actor_id text, p_tenant_id text, p_document_id text) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
SELECT EXISTS (
    SELECT 1
    FROM public.actors principal
    CROSS JOIN LATERAL public.resolve_human_document_access_v2(principal.account_id, p_document_id) access
    WHERE principal.id = p_actor_id
      AND principal.tenant_id = p_tenant_id
      AND principal.kind = 'human'
      AND principal.account_id IS NOT NULL
      AND access.tenant_id = p_tenant_id
      AND access.can_read
      AND NOT EXISTS (
          SELECT 1
          FROM public.enterprise_memberships em
          WHERE em.tenant_id = principal.tenant_id
            AND em.actor_id = principal.id
            AND em.status IN ('suspended', 'offboarded')
      )
      AND NOT EXISTS (
          SELECT 1
          FROM public.enterprise_memberships em
          WHERE em.tenant_id = principal.tenant_id
            AND em.account_id = principal.account_id
            AND em.status IN ('suspended', 'offboarded')
      )
)
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.resolve_agent_document_access_v2(
    p_agent_management_id text,
    p_document_id text
) RETURNS TABLE(
    tenant_id text,
    actor_id text,
    content_role text,
    can_read boolean,
    can_write boolean,
    can_comment boolean
)
    LANGUAGE sql STABLE
    AS $$
WITH principal AS MATERIALIZED (
    SELECT registration.tenant_id,
           registration.actor_id,
           registration.agent_type,
           registration.visibility_scope,
           registration.represented_human_actor_id,
           COALESCE(
               registration.user_artifact_owner_actor_id,
               registration.represented_human_actor_id,
               registration.created_by_actor_id
           ) AS owner_human_id
    FROM public.agent_registrations registration
    WHERE registration.agent_management_id = p_agent_management_id
      AND registration.status = 'active'
      AND NOT EXISTS (
          SELECT 1
          FROM public.enterprise_memberships em
          WHERE em.tenant_id = registration.tenant_id
            AND em.actor_id IN (
                registration.created_by_actor_id,
                registration.represented_human_actor_id,
                registration.user_artifact_owner_actor_id
            )
            AND em.status <> 'active'
      )
      AND NOT EXISTS (
          SELECT 1
          FROM public.actors owner_actor
          JOIN public.enterprise_memberships em
            ON em.tenant_id = owner_actor.tenant_id
           AND em.account_id = owner_actor.account_id
          WHERE owner_actor.tenant_id = registration.tenant_id
            AND owner_actor.id IN (
                registration.created_by_actor_id,
                registration.represented_human_actor_id,
                registration.user_artifact_owner_actor_id
            )
            AND owner_actor.account_id IS NOT NULL
            AND em.status <> 'active'
      )
      AND NOT EXISTS (
          SELECT 1
          FROM public.local_computers lc
          JOIN public.enterprise_memberships em
            ON em.tenant_id = lc.owner_tenant_id
           AND em.actor_id = lc.owner_actor_id
          WHERE lc.computer_id = registration.computer_id
            AND lc.owner_tenant_id = registration.tenant_id
            AND em.status <> 'active'
      )
      AND NOT EXISTS (
          SELECT 1
          FROM public.local_computers lc
          JOIN public.actors comp_owner
            ON comp_owner.tenant_id = lc.owner_tenant_id
           AND comp_owner.id = lc.owner_actor_id
          JOIN public.enterprise_memberships em
            ON em.tenant_id = comp_owner.tenant_id
           AND em.account_id = comp_owner.account_id
          WHERE lc.computer_id = registration.computer_id
            AND lc.owner_tenant_id = registration.tenant_id
            AND comp_owner.account_id IS NOT NULL
            AND em.status <> 'active'
      )
), target_doc AS MATERIALIZED (
    SELECT document.id,
           document.tenant_id,
           document.owner_actor_id,
           document.owner_actor_kind,
           principal.actor_id,
           principal.agent_type,
           principal.visibility_scope,
           principal.represented_human_actor_id,
           principal.owner_human_id
    FROM public.documents document
    JOIN principal
      ON principal.tenant_id = document.tenant_id
    WHERE document.id = p_document_id
      AND document.status = 'active'
), canceled_inbox_candidates AS MATERIALIZED (
    SELECT DISTINCT ari.source_message_id AS message_id
    FROM public.agent_runtime_inputs ari
    WHERE EXISTS (SELECT 1 FROM target_doc)
      AND ari.source_kind = 'inbox'
      AND ari.source_message_id IS NOT NULL
      AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
), withdrawn_message_ids AS MATERIALIZED (
    SELECT c.message_id
    FROM canceled_inbox_candidates c
    LEFT JOIN public.agent_runtime_inputs rem
      ON rem.source_kind = 'inbox'
     AND rem.source_message_id = c.message_id
     AND (rem.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
    WHERE rem.source_message_id IS NULL
), withdrawn_candidate_bindings AS MATERIALIZED (
    SELECT DISTINCT ON (b.id)
           b.id AS binding_id,
           b.tenant_id,
           b.room_id,
           b.document_id,
           b.role,
           b.access_epoch,
           b.updated_at AS binding_updated_at,
           td.owner_actor_kind,
           m.id AS message_id,
           m.created_at AS message_created_at
    FROM target_doc td
    JOIN withdrawn_message_ids wmi ON true
    JOIN public.messages m
      ON m.id = wmi.message_id
     AND m.tenant_id = td.tenant_id
     AND ((m.attachments <> '[]'::jsonb AND m.attachments @> jsonb_build_array(jsonb_build_object('document_id', td.id)))
          OR m.segments @> jsonb_build_array(jsonb_build_object('document_id', td.id)))
    JOIN public.rooms mr
      ON mr.id = m.room_id
     AND mr.tenant_id = m.tenant_id
    JOIN public.document_context_bindings b
      ON b.tenant_id = td.tenant_id
     AND b.document_id = td.id
     AND b.binding_kind = 'room'
     AND b.status = 'active'
     AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
    ORDER BY b.id, m.created_at ASC, m.id ASC
), withdrawn_upload_bindings AS MATERIALIZED (
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.rooms upload_room
      ON upload_room.tenant_id = wcb.tenant_id
     AND (upload_room.id = wcb.room_id OR upload_room.parent_room_id = wcb.room_id)
    JOIN public.room_events upload_evt
      ON upload_evt.tenant_id = wcb.tenant_id
     AND upload_evt.room_id = upload_room.id
     AND upload_evt.event_type = 'document.created'
     AND upload_evt.resource_id = wcb.document_id
), kept_withdrawn_bindings AS MATERIALIZED (
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.rooms sr
      ON sr.tenant_id = wcb.tenant_id
     AND (sr.id = wcb.room_id OR sr.parent_room_id = wcb.room_id)
    JOIN public.messages vm
      ON vm.tenant_id = wcb.tenant_id
     AND vm.room_id = sr.id
     AND vm.id <> wcb.message_id
     AND ((vm.attachments <> '[]'::jsonb AND vm.attachments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
          OR vm.segments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
    LEFT JOIN withdrawn_message_ids vm_w ON vm_w.message_id = vm.id
    WHERE vm_w.message_id IS NULL
    UNION
    SELECT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    WHERE wcb.role = 'viewer'
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.document_events de
      ON de.tenant_id = wcb.tenant_id
     AND de.document_id = wcb.document_id
     AND de.event_type = 'document.binding_updated'
     AND de.resource_kind = 'binding_context'
     AND de.resource_id LIKE ('room_standalone:' || wcb.room_id || '|%')
    LEFT JOIN public.document_events rev
      ON rev.tenant_id = de.tenant_id
     AND rev.document_id = de.document_id
     AND rev.sequence > de.sequence
     AND (rev.event_type = 'document.trashed'
          OR (rev.event_type = 'document.binding_updated'
              AND rev.resource_kind = 'binding_context'
              AND rev.resource_id LIKE ('room_removed:' || wcb.room_id || '|%')))
    WHERE rev.id IS NULL
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.document_events de
      ON de.tenant_id = wcb.tenant_id
     AND de.document_id = wcb.document_id
     AND de.event_type = 'document.created'
     AND de.occurred_at < wcb.message_created_at
    LEFT JOIN withdrawn_upload_bindings wub ON wub.binding_id = wcb.binding_id
    LEFT JOIN public.document_events msg_bind
      ON msg_bind.tenant_id = wcb.tenant_id
     AND msg_bind.document_id = wcb.document_id
     AND msg_bind.event_type = 'document.binding_updated'
     AND msg_bind.resource_kind = 'binding_context'
     AND msg_bind.resource_id LIKE ('room_message_attachment:' || wcb.room_id || '|%')
    LEFT JOIN public.document_events trashed_evt
      ON trashed_evt.tenant_id = wcb.tenant_id
     AND trashed_evt.document_id = wcb.document_id
     AND trashed_evt.event_type = 'document.trashed'
    WHERE (wcb.role = 'editor' OR wcb.owner_actor_kind = 'agent')
      AND wcb.access_epoch = 1
      AND wcb.binding_updated_at < wcb.message_created_at
      AND wub.binding_id IS NULL
      AND msg_bind.id IS NULL
      AND trashed_evt.id IS NULL
), suppressed_room_bindings AS MATERIALIZED (
    SELECT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    LEFT JOIN kept_withdrawn_bindings kb ON kb.binding_id = wcb.binding_id
    WHERE kb.binding_id IS NULL
), evaluated AS (
    SELECT document.tenant_id,
           document.actor_id,
           granted.role_rank,
           wiki_state.is_wiki_page,
           wiki_state.is_staging_generator
    FROM target_doc document
    CROSS JOIN LATERAL (
        SELECT GREATEST(
            CASE WHEN document.owner_actor_id = document.actor_id THEN 4 ELSE 0 END,
            CASE WHEN document.owner_human_id IS NOT NULL AND (
                document.owner_actor_id = document.owner_human_id
                OR (
                    document.owner_actor_kind = 'agent'
                    AND EXISTS (
                        SELECT 1 FROM public.agent_registrations owner_reg
                        WHERE owner_reg.actor_id = document.owner_actor_id
                          AND owner_reg.tenant_id = document.tenant_id
                          AND COALESCE(
                              owner_reg.user_artifact_owner_actor_id,
                              owner_reg.represented_human_actor_id,
                              owner_reg.created_by_actor_id
                          ) = document.owner_human_id
                    )
                )
            ) THEN 4 ELSE 0 END,
            COALESCE((
                SELECT MAX(CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
                FROM public.document_direct_collaborators collab
                WHERE collab.document_id = document.id
                  AND collab.tenant_id = document.tenant_id
                  AND collab.status = 'active'
                  AND (
                      collab.target_actor_id = document.actor_id
                      OR (document.owner_human_id IS NOT NULL AND collab.target_actor_id = document.owner_human_id)
                  )
            ), 0),
            COALESCE((
                SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
                FROM public.document_context_bindings binding
                LEFT JOIN suppressed_room_bindings srb ON srb.binding_id = binding.id
                JOIN public.rooms room
                  ON room.id = binding.room_id
                 AND room.tenant_id = binding.tenant_id
                 AND room.deleted_at IS NULL
                 AND room.deletion_started_at IS NULL
                JOIN public.rooms access_room
                  ON access_room.id = COALESCE(room.parent_room_id, room.id)
                 AND access_room.tenant_id = binding.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                JOIN public.active_room_members member
                  ON member.room_id = access_room.id
                 AND member.tenant_id = binding.tenant_id
                WHERE binding.document_id = document.id
                  AND binding.tenant_id = document.tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind = 'room'
                  AND srb.binding_id IS NULL
                  AND public.room_actor_participating(access_room.id, document.actor_id)
                  AND (
                      (
                          member.actor_id = document.actor_id
                          AND (
                              room.side_chat_kind <> 'btw'
                              OR (
                                  member.room_id = room.id
                                  AND (document.agent_type <> 'anotherme' OR room.owner_human_actor_id = document.represented_human_actor_id)
                              )
                          )
                          AND (
                              access_room.side_chat_kind <> 'btw'
                              OR document.agent_type <> 'anotherme'
                              OR access_room.owner_human_actor_id = document.represented_human_actor_id
                          )
                          AND (
                              document.agent_type <> 'anotherme'
                              OR (
                                  EXISTS (
                                      SELECT 1
                                      FROM public.active_room_members owner_member
                                      WHERE owner_member.room_id = access_room.id
                                        AND owner_member.tenant_id = binding.tenant_id
                                        AND owner_member.actor_id = document.represented_human_actor_id
                                  )
                                  AND public.room_actor_participating(access_room.id, document.represented_human_actor_id)
                              )
                          )
                          AND (
                              document.visibility_scope <> 'sponsor'
                              OR document.owner_human_id IS NULL
                              OR public.room_actor_participating(access_room.id, document.owner_human_id)
                          )
                      )
                      OR (
                          document.owner_human_id IS NOT NULL
                          AND member.actor_id = document.owner_human_id
                          AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = document.owner_human_id)
                          AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = document.owner_human_id)
                          AND public.room_actor_participating(access_room.id, document.owner_human_id)
                      )
                  )
            ), 0),
            COALESCE((
                SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
                FROM public.document_context_bindings binding
                JOIN public.work_items item
                  ON item.id = binding.work_item_id
                 AND item.tenant_id = binding.tenant_id
                WHERE binding.document_id = document.id
                  AND binding.tenant_id = document.tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind = 'task'
                  AND (
                      item.created_by_actor_id = document.actor_id
                      OR (document.owner_human_id IS NOT NULL AND item.created_by_actor_id = document.owner_human_id)
                      OR EXISTS (SELECT 1 FROM public.work_item_assignments assignment
                          WHERE assignment.work_item_id = item.id
                            AND assignment.tenant_id = item.tenant_id
                            AND (assignment.actor_id = document.actor_id
                                 OR (document.owner_human_id IS NOT NULL AND assignment.actor_id = document.owner_human_id)))
                      OR EXISTS (SELECT 1 FROM public.work_item_description_references reference
                          WHERE reference.work_item_id = item.id
                            AND reference.tenant_id = item.tenant_id
                            AND (reference.actor_id = document.actor_id
                                 OR (document.owner_human_id IS NOT NULL AND reference.actor_id = document.owner_human_id)))
                      OR EXISTS (SELECT 1 FROM public.work_item_comment_references reference
                          WHERE reference.work_item_id = item.id
                            AND reference.tenant_id = item.tenant_id
                            AND (reference.actor_id = document.actor_id
                                 OR (document.owner_human_id IS NOT NULL AND reference.actor_id = document.owner_human_id)))
                      OR EXISTS (SELECT 1 FROM public.work_item_access_grants grant_row
                          WHERE grant_row.work_item_id = item.id
                            AND grant_row.tenant_id = item.tenant_id
                            AND (grant_row.actor_id = document.actor_id
                                 OR (document.owner_human_id IS NOT NULL AND grant_row.actor_id = document.owner_human_id)))
                      OR EXISTS (SELECT 1 FROM public.task_execution_participants participant
                          WHERE participant.task_id = item.id
                            AND participant.tenant_id = item.tenant_id
                            AND participant.generation = item.task_execution_generation
                            AND participant.actor_id = document.actor_id)
                  )
            ), 0),
            COALESCE((
                SELECT MAX(CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END)
                FROM public.document_context_bindings binding
                JOIN public.personal_wikis wiki
                  ON wiki.id = binding.wiki_id
                 AND wiki.tenant_id = binding.tenant_id
                 AND wiki.deleted_at IS NULL
                 AND document.owner_human_id IS NOT NULL
                 AND wiki.owner_actor_id = document.owner_human_id
                WHERE binding.document_id = document.id
                  AND binding.tenant_id = document.tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind IN ('wiki_source', 'wiki_page')
            ), 0)
        ) AS role_rank
    ) granted
    CROSS JOIN LATERAL (
        SELECT EXISTS (
            SELECT 1 FROM public.document_context_bindings page
            WHERE page.document_id = document.id
              AND page.tenant_id = document.tenant_id
              AND page.binding_kind = 'wiki_page'
        ) AS is_wiki_page,
        EXISTS (
            SELECT 1 FROM public.document_context_bindings binding
            JOIN public.document_wiki_refreshes refresh
              ON refresh.wiki_id = binding.wiki_id
             AND refresh.tenant_id = binding.tenant_id
             AND refresh.generator_agent_actor_id = document.actor_id
             AND refresh.status = 'staging'
            JOIN public.personal_wikis wiki
              ON wiki.id = binding.wiki_id
             AND wiki.tenant_id = binding.tenant_id
             AND wiki.deleted_at IS NULL
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'wiki_page'
              AND binding.role <> 'viewer'
        ) AS is_staging_generator
    ) wiki_state
    WHERE (granted.role_rank > 0 OR wiki_state.is_staging_generator)
      AND NOT EXISTS (
          SELECT 1
          FROM (
              SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
              FROM public.capture_sessions cap
              WHERE cap.transcript_document_id = document.id
                AND cap.tenant_id = document.tenant_id
              UNION
              SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
              FROM public.capture_sessions cap
              WHERE cap.document_id = document.id
                AND cap.tenant_id = document.tenant_id
              UNION
              SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
              FROM public.capture_sessions cap
              WHERE cap.source_audio_document_id = document.id
                AND cap.tenant_id = document.tenant_id
          ) cap
          WHERE NOT (
              cap.hidden_at IS NULL
              AND EXISTS (
                  SELECT 1
                  FROM public.rooms cap_room
                  JOIN public.rooms cap_access_room
                    ON cap_access_room.id = COALESCE(cap_room.parent_room_id, cap_room.id)
                   AND cap_access_room.tenant_id = cap_room.tenant_id
                   AND cap_access_room.parent_room_id IS NULL
                   AND cap_access_room.deleted_at IS NULL
                   AND cap_access_room.deletion_started_at IS NULL
                  WHERE cap_room.id = cap.room_id
                    AND cap_room.tenant_id = cap.tenant_id
                    AND cap_room.deleted_at IS NULL
                    AND cap_room.deletion_started_at IS NULL
                    AND (
                        (
                            document.agent_type <> 'anotherme'
                            AND EXISTS (
                                SELECT 1
                                FROM public.active_room_members agent_mem
                                WHERE agent_mem.tenant_id = cap.tenant_id
                                  AND agent_mem.room_id = cap_access_room.id
                                  AND agent_mem.actor_id = document.actor_id
                            )
                            AND public.room_actor_participating(cap_access_room.id, document.actor_id)
                            AND (
                                cap_room.side_chat_kind <> 'btw'
                                OR cap_access_room.id = cap_room.id
                            )
                            AND (
                                document.visibility_scope <> 'sponsor'
                                OR document.owner_human_id IS NULL
                                OR public.room_actor_participating(cap_access_room.id, document.owner_human_id)
                            )
                        )
                        OR (
                            document.owner_human_id IS NOT NULL
                            AND (cap_room.side_chat_kind <> 'btw' OR cap_room.owner_human_actor_id = document.owner_human_id)
                            AND (cap_access_room.side_chat_kind <> 'btw' OR cap_access_room.owner_human_actor_id = document.owner_human_id)
                            AND (
                                (
                                    cap.created_by_actor_id = document.owner_human_id
                                    AND (
                                        cap_access_room.direct_human_actor_id = document.owner_human_id
                                        OR cap_access_room.channel_human_actor_id = document.owner_human_id
                                        OR (
                                            cap_access_room.side_chat_kind = 'btw'
                                            AND cap_access_room.owner_human_actor_id = document.owner_human_id
                                        )
                                    )
                                    AND NOT EXISTS (
                                        SELECT 1
                                        FROM public.room_member_states departed_personal
                                        WHERE departed_personal.room_id = cap_access_room.id
                                          AND departed_personal.actor_id = document.owner_human_id
                                          AND departed_personal.left_at IS NOT NULL
                                          AND NOT EXISTS (
                                              SELECT 1
                                              FROM public.room_members active_personal
                                              WHERE active_personal.tenant_id = cap.tenant_id
                                                AND active_personal.room_id = cap_access_room.id
                                                AND active_personal.actor_id = document.owner_human_id
                                                AND active_personal.membership_epoch_id <> departed_personal.participation_epoch_id
                                          )
                                    )
                                )
                                OR EXISTS (
                                    SELECT 1
                                    FROM public.room_members membership
                                    LEFT JOIN public.room_membership_event_floors parent_floor
                                      ON parent_floor.membership_epoch_id = membership.membership_epoch_id
                                     AND parent_floor.room_id = cap_access_room.id
                                    LEFT JOIN public.room_membership_event_floors room_floor
                                      ON room_floor.membership_epoch_id = membership.membership_epoch_id
                                     AND room_floor.room_id = cap_room.id
                                    WHERE membership.tenant_id = cap.tenant_id
                                      AND membership.room_id = cap_access_room.id
                                      AND membership.actor_id = document.owner_human_id
                                      AND NOT EXISTS (
                                          SELECT 1
                                          FROM public.room_member_states departed
                                          WHERE departed.room_id = membership.room_id
                                            AND departed.actor_id = membership.actor_id
                                            AND departed.participation_epoch_id = membership.membership_epoch_id
                                            AND departed.left_at IS NOT NULL
                                      )
                                      AND (
                                          (
                                              COALESCE(parent_floor.floor_room_seq, 0::bigint) = 0
                                              AND COALESCE(room_floor.floor_room_seq, 0::bigint) = 0
                                          )
                                          OR (
                                              NOT EXISTS (
                                                  SELECT 1
                                                  FROM public.room_member_states prior_departure
                                                  WHERE prior_departure.room_id = membership.room_id
                                                    AND prior_departure.actor_id = membership.actor_id
                                                    AND prior_departure.left_at IS NOT NULL
                                                    AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                                              )
                                              AND NOT EXISTS (
                                                  SELECT 1
                                                  FROM public.room_events prior_removed
                                                  WHERE prior_removed.room_id = membership.room_id
                                                    AND prior_removed.tenant_id = membership.tenant_id
                                                    AND prior_removed.event_type = 'room.member.removed'
                                                    AND prior_removed.resource_id = membership.actor_id
                                                    AND prior_removed.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                              )
                                              AND NOT EXISTS (
                                                  SELECT 1
                                                  FROM public.room_events prior_left
                                                  WHERE prior_left.room_id = membership.room_id
                                                    AND prior_left.tenant_id = membership.tenant_id
                                                    AND prior_left.event_type = 'room.participation.changed'
                                                    AND prior_left.resource_id = membership.actor_id
                                                    AND prior_left.payload ->> 'status' = 'left'
                                                    AND prior_left.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                              )
                                              AND NOT EXISTS (
                                                  SELECT 1
                                                  FROM public.room_events prior_added
                                                  WHERE prior_added.room_id = membership.room_id
                                                    AND prior_added.tenant_id = membership.tenant_id
                                                    AND prior_added.event_type = 'room.member.added'
                                                    AND prior_added.resource_id = membership.actor_id
                                                  OFFSET 1
                                                  LIMIT 1
                                              )
                                          )
                                          OR (
                                              CASE
                                                  WHEN COALESCE(room_floor.floor_room_seq, 0::bigint) > 0 THEN
                                                      COALESCE(
                                                          (
                                                              SELECT cap_ev.room_seq > COALESCE(room_floor.floor_room_seq, 0::bigint)
                                                              FROM public.room_events cap_ev
                                                              WHERE cap_ev.room_id = cap.room_id
                                                                AND cap_ev.tenant_id = cap.tenant_id
                                                                AND cap_ev.event_type = 'capture.session.changed'
                                                                AND cap_ev.payload ->> 'status' = 'starting'
                                                                AND cap_ev.resource_id = cap.id
                                                              ORDER BY cap_ev.room_seq ASC
                                                              LIMIT 1
                                                          ),
                                                          cap.created_at >= membership.joined_at
                                                      )
                                                  ELSE
                                                      cap.created_at >= membership.joined_at
                                              END
                                          )
                                      )
                                )
                            )
                        )
                    )
              )
          )
      )
), resolved AS (
    SELECT evaluated.tenant_id,
           evaluated.actor_id,
           CASE
               WHEN evaluated.is_wiki_page AND evaluated.is_staging_generator THEN 'editor'
               WHEN evaluated.is_wiki_page THEN 'viewer'
               WHEN evaluated.role_rank = 4 THEN 'owner'
               WHEN evaluated.role_rank = 3 THEN 'manager'
               WHEN evaluated.role_rank = 2 THEN 'editor'
               ELSE 'viewer'
           END AS role
    FROM evaluated
)
SELECT resolved.tenant_id,
       resolved.actor_id,
       resolved.role,
       true,
       resolved.role <> 'viewer',
       true
FROM resolved
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.resolve_human_documents_access_v2(
    p_account_id text,
    p_document_ids text[] DEFAULT NULL
)
RETURNS TABLE(
    document_id text,
    tenant_id text,
    actor_id text,
    actor_kind text,
    actor_display_name text,
    can_read boolean,
    can_write boolean,
    can_manage boolean,
    can_comment boolean,
    content_role text,
    access_sources jsonb
)
    LANGUAGE plpgsql STABLE ROWS 500
    AS $$
DECLARE
    v_actor_id text;
    v_tenant_id text;
    v_actor_kind text;
    v_actor_display_name text;
    v_candidate_count integer;
    v_has_canceled_inbox boolean;
    v_has_captures boolean;
BEGIN
    IF p_account_id IS NULL OR p_account_id = '' THEN
        RETURN;
    END IF;

    IF p_document_ids IS NOT NULL THEN
        v_candidate_count := cardinality(p_document_ids);
        IF v_candidate_count = 0 THEN
            RETURN;
        END IF;
    END IF;

    SELECT actor.id, actor.tenant_id, actor.kind, actor.display_name,
           (canceled_inbox.present IS NOT NULL),
           (tenant_captures_present.present IS NOT NULL)
    INTO v_actor_id, v_tenant_id, v_actor_kind, v_actor_display_name, v_has_canceled_inbox, v_has_captures
    FROM public.actors actor
    LEFT JOIN public.enterprise_memberships em_actor
      ON em_actor.tenant_id = actor.tenant_id
     AND em_actor.actor_id = actor.id
     AND em_actor.status <> 'active'
    LEFT JOIN public.enterprise_memberships em_acct
      ON em_acct.tenant_id = actor.tenant_id
     AND em_acct.account_id = actor.account_id
     AND em_acct.status <> 'active'
    LEFT JOIN (
        SELECT true AS present
        FROM public.agent_runtime_inputs ari
        WHERE ari.source_kind = 'inbox'
          AND ari.source_message_id IS NOT NULL
          AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
        LIMIT 1
    ) canceled_inbox ON true
    LEFT JOIN LATERAL (
        SELECT true AS present
        FROM public.capture_sessions cs
        WHERE cs.tenant_id = actor.tenant_id
        LIMIT 1
    ) tenant_captures_present ON true
    WHERE actor.account_id = p_account_id
      AND actor.kind = 'human'
      AND em_actor.id IS NULL
      AND em_acct.id IS NULL
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN;
    END IF;

    IF p_document_ids IS NULL THEN
        IF NOT v_has_canceled_inbox AND NOT v_has_captures THEN
            RETURN QUERY
            WITH owned_agents AS (
                SELECT reg.actor_id
                FROM public.agent_registrations reg
                WHERE reg.tenant_id = v_tenant_id
                  AND COALESCE(
                      reg.user_artifact_owner_actor_id,
                      reg.represented_human_actor_id,
                      reg.created_by_actor_id
                  ) = v_actor_id
            ),
            participating_root_rooms AS MATERIALIZED (
                SELECT access_room.id AS root_room_id
                FROM public.active_room_members member
                JOIN public.rooms access_room
                  ON access_room.id = member.room_id
                 AND access_room.tenant_id = member.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_member_states rms
                  ON rms.room_id = access_room.id
                 AND rms.actor_id = v_actor_id
                 AND rms.participation_epoch_id = member.membership_epoch_id
                 AND rms.left_at IS NOT NULL
                WHERE member.actor_id = v_actor_id
                  AND member.tenant_id = v_tenant_id
                  AND rms.room_id IS NULL
            ),
            participating_rooms AS MATERIALIZED (
                SELECT prr.root_room_id AS room_id
                FROM participating_root_rooms prr
                UNION ALL
                SELECT child.id AS room_id
                FROM participating_root_rooms prr
                JOIN public.rooms child
                  ON child.parent_room_id = prr.root_room_id
                 AND child.tenant_id = v_tenant_id
                 AND child.deleted_at IS NULL
                 AND child.deletion_started_at IS NULL
                 AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = v_actor_id)
            ),
            accessible_tasks AS (
                SELECT assignment.work_item_id
                FROM public.work_item_assignments assignment
                WHERE assignment.actor_id = v_actor_id
                  AND assignment.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_description_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_comment_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT grant_row.work_item_id
                FROM public.work_item_access_grants grant_row
                WHERE grant_row.actor_id = v_actor_id
                  AND grant_row.tenant_id = v_tenant_id
            ),
            raw_grants AS (
                SELECT d.id AS document_id, 4 AS role_rank
                FROM public.documents d
                WHERE d.tenant_id = v_tenant_id
                  AND d.owner_actor_id = v_actor_id
                  AND d.status = 'active'

                UNION ALL

                SELECT d.id AS document_id, 4 AS role_rank
                FROM owned_agents oa
                JOIN public.documents d
                  ON d.tenant_id = v_tenant_id
                 AND d.owner_actor_id = oa.actor_id
                 AND d.status = 'active'
                 AND d.owner_actor_kind = 'agent'

                UNION ALL

                SELECT collab.document_id,
                       CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_direct_collaborators collab
                WHERE collab.target_actor_id = v_actor_id
                  AND collab.tenant_id = v_tenant_id
                  AND collab.status = 'active'

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM participating_rooms pr
                JOIN public.document_context_bindings binding
                  ON binding.room_id = pr.room_id
                 AND binding.tenant_id = v_tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'room'

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_context_bindings binding
                JOIN public.work_items item
                  ON item.id = binding.work_item_id
                 AND item.tenant_id = binding.tenant_id
                WHERE binding.tenant_id = v_tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind = 'task'
                  AND item.created_by_actor_id = v_actor_id

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM accessible_tasks ta
                JOIN public.work_items item
                  ON item.id = ta.work_item_id
                 AND item.tenant_id = v_tenant_id
                JOIN public.document_context_bindings binding
                  ON binding.work_item_id = item.id
                 AND binding.tenant_id = item.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'task'

                UNION ALL

                SELECT binding.document_id,
                       CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
                FROM public.personal_wikis wiki
                JOIN public.document_context_bindings binding
                  ON binding.wiki_id = wiki.id
                 AND binding.tenant_id = wiki.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind IN ('wiki_source', 'wiki_page')
                WHERE wiki.tenant_id = v_tenant_id
                  AND wiki.owner_actor_id = v_actor_id
                  AND wiki.deleted_at IS NULL
            ),
            granted AS (
                SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
                FROM raw_grants rg
                GROUP BY rg.document_id
            ),
            wiki_pages AS (
                SELECT DISTINCT page.document_id
                FROM public.document_context_bindings page
                WHERE page.tenant_id = v_tenant_id
                  AND page.binding_kind = 'wiki_page'
            )
            SELECT d.id,
                   v_tenant_id,
                   v_actor_id,
                   v_actor_kind,
                   v_actor_display_name,
                   true,
                   (wp.document_id IS NULL) AND g.role_rank >= 2,
                   (wp.document_id IS NULL) AND g.role_rank >= 3,
                   true,
                   CASE
                       WHEN wp.document_id IS NOT NULL THEN 'viewer'
                       WHEN g.role_rank = 4 THEN 'owner'
                       WHEN g.role_rank = 3 THEN 'manager'
                       WHEN g.role_rank = 2 THEN 'editor'
                       ELSE 'viewer'
                   END,
                   CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                       'schema_version', 2,
                       'source_id', 'owner:' || d.id,
                       'source_version', 1,
                       'source_kind', 'owner',
                       'status', 'active',
                       'role', 'owner',
                       'grantor_actor_id', d.owner_actor_id,
                       'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                       'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                       'created_at', d.created_at,
                       'updated_at', d.updated_at
                   ))
                   ELSE '[]'::jsonb END
            FROM granted g
            JOIN public.documents d
              ON d.id = g.document_id
             AND d.tenant_id = v_tenant_id
             AND d.status = 'active'
            LEFT JOIN wiki_pages wp
              ON wp.document_id = d.id;
        ELSE
            RETURN QUERY
            WITH owned_agents AS (
                SELECT reg.actor_id
                FROM public.agent_registrations reg
                WHERE reg.tenant_id = v_tenant_id
                  AND COALESCE(
                      reg.user_artifact_owner_actor_id,
                      reg.represented_human_actor_id,
                      reg.created_by_actor_id
                  ) = v_actor_id
            ),
            participating_root_rooms AS MATERIALIZED (
                SELECT access_room.id AS root_room_id
                FROM public.active_room_members member
                JOIN public.rooms access_room
                  ON access_room.id = member.room_id
                 AND access_room.tenant_id = member.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_member_states rms
                  ON rms.room_id = access_room.id
                 AND rms.actor_id = v_actor_id
                 AND rms.participation_epoch_id = member.membership_epoch_id
                 AND rms.left_at IS NOT NULL
                WHERE member.actor_id = v_actor_id
                  AND member.tenant_id = v_tenant_id
                  AND rms.room_id IS NULL
            ),
            participating_rooms AS MATERIALIZED (
                SELECT prr.root_room_id AS room_id
                FROM participating_root_rooms prr
                UNION ALL
                SELECT child.id AS room_id
                FROM participating_root_rooms prr
                JOIN public.rooms child
                  ON child.parent_room_id = prr.root_room_id
                 AND child.tenant_id = v_tenant_id
                 AND child.deleted_at IS NULL
                 AND child.deletion_started_at IS NULL
                 AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = v_actor_id)
            ),
            canceled_inbox_candidates AS MATERIALIZED (
                SELECT DISTINCT ari.source_message_id AS message_id
                FROM public.agent_runtime_inputs ari
                WHERE EXISTS (SELECT 1 FROM participating_rooms)
                  AND ari.source_kind = 'inbox'
                  AND ari.source_message_id IS NOT NULL
                  AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
            ),
            withdrawn_message_ids AS MATERIALIZED (
                SELECT c.message_id
                FROM canceled_inbox_candidates c
                LEFT JOIN public.agent_runtime_inputs rem
                  ON rem.source_kind = 'inbox'
                 AND rem.source_message_id = c.message_id
                 AND (rem.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
                WHERE rem.source_message_id IS NULL
            ),
            withdrawn_candidate_bindings AS MATERIALIZED (
                SELECT DISTINCT ON (b.id)
                       b.id AS binding_id,
                       b.tenant_id,
                       b.room_id,
                       b.document_id,
                       b.role,
                       b.access_epoch,
                       b.updated_at AS binding_updated_at,
                       d.owner_actor_kind,
                       m.id AS message_id,
                       m.created_at AS message_created_at
                FROM withdrawn_message_ids wmi
                JOIN public.messages m
                  ON m.id = wmi.message_id
                 AND m.tenant_id = v_tenant_id
                JOIN public.rooms mr
                  ON mr.id = m.room_id
                 AND mr.tenant_id = m.tenant_id
                CROSS JOIN LATERAL (
                    SELECT elem->>'document_id' AS document_id
                    FROM jsonb_array_elements(m.attachments) elem
                    WHERE m.attachments <> '[]'::jsonb
                      AND COALESCE(elem->>'document_id', '') <> ''
                    UNION
                    SELECT seg->>'document_id' AS document_id
                    FROM jsonb_array_elements(m.segments) seg
                    WHERE COALESCE(seg->>'document_id', '') <> ''
                ) doc_ref
                JOIN public.document_context_bindings b
                  ON b.tenant_id = v_tenant_id
                 AND b.document_id = doc_ref.document_id
                 AND b.binding_kind = 'room'
                 AND b.status = 'active'
                 AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
                JOIN participating_rooms pr
                  ON pr.room_id = b.room_id
                JOIN public.documents d
                  ON d.id = b.document_id
                 AND d.tenant_id = b.tenant_id
                ORDER BY b.id, m.created_at ASC, m.id ASC
            ),
            withdrawn_binding_rooms AS MATERIALIZED (
                SELECT wcb.binding_id,
                       wcb.tenant_id,
                       wcb.room_id,
                       wcb.document_id,
                       wcb.message_id,
                       sr.id AS scope_room_id
                FROM withdrawn_candidate_bindings wcb
                JOIN public.rooms sr
                  ON sr.tenant_id = wcb.tenant_id
                 AND (sr.id = wcb.room_id OR sr.parent_room_id = wcb.room_id)
            ),
            withdrawn_upload_bindings AS MATERIALIZED (
                SELECT DISTINCT wbr.binding_id
                FROM withdrawn_binding_rooms wbr
                JOIN public.room_events upload_evt
                  ON upload_evt.tenant_id = wbr.tenant_id
                 AND upload_evt.room_id = wbr.scope_room_id
                 AND upload_evt.event_type = 'document.created'
                 AND upload_evt.resource_id = wbr.document_id
            ),
            withdrawn_doc_events AS MATERIALIZED (
                SELECT wcb.binding_id,
                       MAX(de.sequence) FILTER (
                           WHERE de.event_type = 'document.binding_updated'
                             AND de.resource_kind = 'binding_context'
                             AND de.resource_id LIKE ('room_standalone:' || wcb.room_id || '|%')
                       ) AS max_standalone_seq,
                       MAX(de.sequence) FILTER (
                           WHERE de.event_type = 'document.trashed'
                              OR (de.event_type = 'document.binding_updated'
                                  AND de.resource_kind = 'binding_context'
                                  AND de.resource_id LIKE ('room_removed:' || wcb.room_id || '|%'))
                       ) AS max_revocation_seq,
                       bool_or(de.event_type = 'document.created' AND de.occurred_at < wcb.message_created_at) AS has_created_before_msg,
                       bool_or(
                           de.event_type = 'document.binding_updated'
                           AND de.resource_kind = 'binding_context'
                           AND de.resource_id LIKE ('room_message_attachment:' || wcb.room_id || '|%')
                       ) AS has_msg_bind,
                       bool_or(de.event_type = 'document.trashed') AS has_trashed
                FROM withdrawn_candidate_bindings wcb
                JOIN public.document_events de
                  ON de.tenant_id = wcb.tenant_id
                 AND de.document_id = wcb.document_id
                 AND de.event_type IN ('document.binding_updated', 'document.trashed', 'document.created')
                GROUP BY wcb.binding_id
            ),
            kept_withdrawn_bindings AS MATERIALIZED (
                SELECT DISTINCT wbr.binding_id
                FROM withdrawn_binding_rooms wbr
                JOIN public.messages vm
                  ON vm.tenant_id = wbr.tenant_id
                 AND vm.room_id = wbr.scope_room_id
                 AND vm.id <> wbr.message_id
                 AND ((vm.attachments <> '[]'::jsonb AND vm.attachments @> jsonb_build_array(jsonb_build_object('document_id', wbr.document_id)))
                      OR vm.segments @> jsonb_build_array(jsonb_build_object('document_id', wbr.document_id)))
                LEFT JOIN withdrawn_message_ids vm_w ON vm_w.message_id = vm.id
                WHERE vm_w.message_id IS NULL
                UNION
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                WHERE wcb.role = 'viewer'
                UNION
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                JOIN withdrawn_doc_events wde ON wde.binding_id = wcb.binding_id
                LEFT JOIN withdrawn_upload_bindings wub ON wub.binding_id = wcb.binding_id
                WHERE (wde.max_standalone_seq IS NOT NULL AND wde.max_standalone_seq >= COALESCE(wde.max_revocation_seq, 0))
                   OR (
                       (wcb.role = 'editor' OR wcb.owner_actor_kind = 'agent')
                       AND wcb.access_epoch = 1
                       AND wcb.binding_updated_at < wcb.message_created_at
                       AND COALESCE(wde.has_created_before_msg, false)
                       AND wub.binding_id IS NULL
                       AND NOT COALESCE(wde.has_msg_bind, false)
                       AND NOT COALESCE(wde.has_trashed, false)
                   )
            ),
            suppressed_room_bindings AS MATERIALIZED (
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                LEFT JOIN kept_withdrawn_bindings kb ON kb.binding_id = wcb.binding_id
                WHERE kb.binding_id IS NULL
            ),
            accessible_tasks AS (
                SELECT assignment.work_item_id
                FROM public.work_item_assignments assignment
                WHERE assignment.actor_id = v_actor_id
                  AND assignment.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_description_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_comment_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT grant_row.work_item_id
                FROM public.work_item_access_grants grant_row
                WHERE grant_row.actor_id = v_actor_id
                  AND grant_row.tenant_id = v_tenant_id
            ),
            raw_grants AS (
                SELECT d.id AS document_id, 4 AS role_rank
                FROM public.documents d
                WHERE d.tenant_id = v_tenant_id
                  AND d.owner_actor_id = v_actor_id
                  AND d.status = 'active'

                UNION ALL

                SELECT d.id AS document_id, 4 AS role_rank
                FROM owned_agents oa
                JOIN public.documents d
                  ON d.tenant_id = v_tenant_id
                 AND d.owner_actor_id = oa.actor_id
                 AND d.status = 'active'
                 AND d.owner_actor_kind = 'agent'

                UNION ALL

                SELECT collab.document_id,
                       CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_direct_collaborators collab
                WHERE collab.target_actor_id = v_actor_id
                  AND collab.tenant_id = v_tenant_id
                  AND collab.status = 'active'

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM participating_rooms pr
                JOIN public.document_context_bindings binding
                  ON binding.room_id = pr.room_id
                 AND binding.tenant_id = v_tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'room'
                LEFT JOIN suppressed_room_bindings srb
                  ON srb.binding_id = binding.id
                WHERE srb.binding_id IS NULL

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_context_bindings binding
                JOIN public.work_items item
                  ON item.id = binding.work_item_id
                 AND item.tenant_id = binding.tenant_id
                WHERE binding.tenant_id = v_tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind = 'task'
                  AND item.created_by_actor_id = v_actor_id

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM accessible_tasks ta
                JOIN public.work_items item
                  ON item.id = ta.work_item_id
                 AND item.tenant_id = v_tenant_id
                JOIN public.document_context_bindings binding
                  ON binding.work_item_id = item.id
                 AND binding.tenant_id = item.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'task'

                UNION ALL

                SELECT binding.document_id,
                       CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
                FROM public.personal_wikis wiki
                JOIN public.document_context_bindings binding
                  ON binding.wiki_id = wiki.id
                 AND binding.tenant_id = wiki.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind IN ('wiki_source', 'wiki_page')
                WHERE wiki.tenant_id = v_tenant_id
                  AND wiki.owner_actor_id = v_actor_id
                  AND wiki.deleted_at IS NULL
            ),
            granted AS (
                SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
                FROM raw_grants rg
                GROUP BY rg.document_id
            ),
            tenant_captures AS MATERIALIZED (
                SELECT cap.id AS capture_id, cap.tenant_id, cap.room_id,
                       cap.created_by_actor_id, cap.created_at, cap.hidden_at,
                       cap.transcript_document_id, cap.document_id, cap.source_audio_document_id
                FROM public.capture_sessions cap
                WHERE cap.tenant_id = v_tenant_id
            ),
            capture_rooms AS MATERIALIZED (
                SELECT tc.capture_id, tc.tenant_id, tc.room_id,
                       tc.created_at, access_room.id AS access_room_id,
                       (
                           tc.created_by_actor_id = v_actor_id
                           AND (
                               access_room.direct_human_actor_id = v_actor_id
                               OR access_room.channel_human_actor_id = v_actor_id
                               OR (access_room.side_chat_kind = 'btw' AND access_room.owner_human_actor_id = v_actor_id)
                           )
                       ) AS is_personal_creator,
                       membership.membership_epoch_id,
                       membership.joined_at,
                       COALESCE(parent_floor.floor_room_seq, 0::bigint) AS parent_floor_seq,
                       COALESCE(room_floor.floor_room_seq, 0::bigint) AS room_floor_seq
                FROM tenant_captures tc
                JOIN public.rooms room
                  ON room.id = tc.room_id
                 AND room.tenant_id = tc.tenant_id
                 AND room.deleted_at IS NULL
                 AND room.deletion_started_at IS NULL
                 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
                JOIN public.rooms access_room
                  ON access_room.id = COALESCE(room.parent_room_id, room.id)
                 AND access_room.tenant_id = room.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_members membership
                  ON membership.tenant_id = tc.tenant_id
                 AND membership.room_id = access_room.id
                 AND membership.actor_id = v_actor_id
                LEFT JOIN public.room_membership_event_floors parent_floor
                  ON parent_floor.membership_epoch_id = membership.membership_epoch_id
                 AND parent_floor.room_id = access_room.id
                LEFT JOIN public.room_membership_event_floors room_floor
                  ON room_floor.membership_epoch_id = membership.membership_epoch_id
                 AND room_floor.room_id = room.id
                WHERE tc.hidden_at IS NULL
            ),
            capture_member_states AS (
                SELECT rms.room_id,
                       bool_or(rms.left_at IS NOT NULL AND (cr.membership_epoch_id IS NULL OR rms.participation_epoch_id IS NULL OR rms.participation_epoch_id = cr.membership_epoch_id)) AS departed_personal,
                       bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id = cr.membership_epoch_id) AS departed_member,
                       bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id IS DISTINCT FROM cr.membership_epoch_id) AS had_prior_departure
                FROM (SELECT DISTINCT cr0.access_room_id, cr0.membership_epoch_id FROM capture_rooms cr0) cr
                JOIN public.room_member_states rms
                  ON rms.room_id = cr.access_room_id
                 AND rms.actor_id = v_actor_id
                GROUP BY rms.room_id
            ),
            capture_rejoin_events AS (
                SELECT ev.room_id,
                       bool_or(
                           (ev.event_type = 'room.member.removed' AND ev.room_seq <= cr.parent_floor_seq)
                           OR (ev.event_type = 'room.participation.changed' AND ev.payload ->> 'status' = 'left' AND ev.room_seq <= cr.parent_floor_seq)
                       ) AS had_prior_exit,
                       COUNT(*) FILTER (WHERE ev.event_type = 'room.member.added') > 1 AS had_multi_add
                FROM (
                    SELECT DISTINCT cr0.access_room_id, cr0.tenant_id, cr0.parent_floor_seq
                    FROM capture_rooms cr0
                    WHERE cr0.membership_epoch_id IS NOT NULL
                      AND (cr0.parent_floor_seq > 0 OR cr0.room_floor_seq > 0)
                ) cr
                JOIN public.room_events ev
                  ON ev.room_id = cr.access_room_id
                 AND ev.tenant_id = cr.tenant_id
                 AND ev.resource_id = v_actor_id
                 AND ev.event_type IN ('room.member.removed', 'room.participation.changed', 'room.member.added')
                GROUP BY ev.room_id
            ),
            capture_starting_seq AS (
                SELECT cr.capture_id, MIN(cap_ev.room_seq) AS starting_room_seq
                FROM (
                    SELECT DISTINCT cr0.capture_id, cr0.room_id, cr0.tenant_id
                    FROM capture_rooms cr0
                    WHERE cr0.membership_epoch_id IS NOT NULL
                      AND cr0.room_floor_seq > 0
                ) cr
                JOIN public.room_events cap_ev
                  ON cap_ev.room_id = cr.room_id
                 AND cap_ev.tenant_id = cr.tenant_id
                 AND cap_ev.event_type = 'capture.session.changed'
                 AND cap_ev.payload ->> 'status' = 'starting'
                 AND cap_ev.resource_id = cr.capture_id
                GROUP BY cr.capture_id
            ),
            allowed_captures AS (
                SELECT cr.capture_id
                FROM capture_rooms cr
                LEFT JOIN capture_member_states cms ON cms.room_id = cr.access_room_id
                LEFT JOIN capture_rejoin_events cre ON cre.room_id = cr.access_room_id
                LEFT JOIN capture_starting_seq css ON css.capture_id = cr.capture_id
                WHERE (cr.is_personal_creator AND NOT COALESCE(cms.departed_personal, false))
                   OR (
                       cr.membership_epoch_id IS NOT NULL
                       AND NOT COALESCE(cms.departed_member, false)
                       AND (
                           (cr.parent_floor_seq = 0 AND cr.room_floor_seq = 0)
                           OR NOT (
                               COALESCE(cms.had_prior_departure, false)
                               OR COALESCE(cre.had_prior_exit, false)
                               OR COALESCE(cre.had_multi_add, false)
                           )
                           OR (
                               CASE
                                   WHEN cr.room_floor_seq > 0 THEN
                                       CASE
                                           WHEN css.starting_room_seq IS NOT NULL THEN css.starting_room_seq > cr.room_floor_seq
                                           ELSE cr.created_at >= cr.joined_at
                                       END
                                   ELSE cr.created_at >= cr.joined_at
                               END
                           )
                       )
                   )
            ),
            blocked_capture_docs AS (
                SELECT DISTINCT doc_ids.document_id
                FROM tenant_captures tc
                LEFT JOIN allowed_captures ac ON ac.capture_id = tc.capture_id
                CROSS JOIN LATERAL (
                    VALUES (tc.transcript_document_id), (tc.document_id), (tc.source_audio_document_id)
                ) AS doc_ids(document_id)
                WHERE ac.capture_id IS NULL
                  AND doc_ids.document_id IS NOT NULL
            ),
            wiki_pages AS (
                SELECT DISTINCT page.document_id
                FROM public.document_context_bindings page
                WHERE page.tenant_id = v_tenant_id
                  AND page.binding_kind = 'wiki_page'
            )
            SELECT d.id,
                   v_tenant_id,
                   v_actor_id,
                   v_actor_kind,
                   v_actor_display_name,
                   true,
                   (wp.document_id IS NULL) AND g.role_rank >= 2,
                   (wp.document_id IS NULL) AND g.role_rank >= 3,
                   true,
                   CASE
                       WHEN wp.document_id IS NOT NULL THEN 'viewer'
                       WHEN g.role_rank = 4 THEN 'owner'
                       WHEN g.role_rank = 3 THEN 'manager'
                       WHEN g.role_rank = 2 THEN 'editor'
                       ELSE 'viewer'
                   END,
                   CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                       'schema_version', 2,
                       'source_id', 'owner:' || d.id,
                       'source_version', 1,
                       'source_kind', 'owner',
                       'status', 'active',
                       'role', 'owner',
                       'grantor_actor_id', d.owner_actor_id,
                       'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                       'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                       'created_at', d.created_at,
                       'updated_at', d.updated_at
                   ))
                   ELSE '[]'::jsonb END
            FROM granted g
            JOIN public.documents d
              ON d.id = g.document_id
             AND d.tenant_id = v_tenant_id
             AND d.status = 'active'
            LEFT JOIN wiki_pages wp
              ON wp.document_id = d.id
            LEFT JOIN blocked_capture_docs bcd
              ON bcd.document_id = d.id
            WHERE bcd.document_id IS NULL;
        END IF;
    ELSIF v_candidate_count <= 200 THEN
        IF NOT v_has_canceled_inbox AND NOT v_has_captures THEN
            RETURN QUERY
            WITH candidate_docs AS MATERIALIZED (
                SELECT d.id,
                       d.tenant_id,
                       d.owner_actor_id,
                       d.owner_actor_kind,
                       d.created_at,
                       d.updated_at
                FROM (
                    SELECT DISTINCT req_id
                    FROM unnest(p_document_ids) AS req(req_id)
                    WHERE req_id IS NOT NULL
                ) req
                JOIN public.documents d
                  ON d.id = req.req_id
                 AND d.tenant_id = v_tenant_id
                 AND d.status = 'active'
            ),
            candidate_room_bindings AS MATERIALIZED (
                SELECT d.id AS document_id,
                       d.owner_actor_kind,
                       binding.id AS binding_id,
                       binding.tenant_id,
                       binding.room_id,
                       binding.role,
                       binding.access_epoch,
                       binding.updated_at AS binding_updated_at
                FROM candidate_docs d
                JOIN public.document_context_bindings binding
                  ON binding.document_id = d.id
                 AND binding.tenant_id = d.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'room'
                JOIN public.rooms room
                  ON room.id = binding.room_id
                 AND room.tenant_id = binding.tenant_id
                 AND room.deleted_at IS NULL
                 AND room.deletion_started_at IS NULL
                 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
                JOIN public.rooms access_room
                  ON access_room.id = COALESCE(room.parent_room_id, room.id)
                 AND access_room.tenant_id = binding.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                JOIN public.active_room_members member
                  ON member.room_id = access_room.id
                 AND member.actor_id = v_actor_id
                 AND member.tenant_id = binding.tenant_id
                LEFT JOIN public.room_member_states rms
                  ON rms.room_id = access_room.id
                 AND rms.actor_id = v_actor_id
                 AND rms.participation_epoch_id = member.membership_epoch_id
                 AND rms.left_at IS NOT NULL
                WHERE d.owner_actor_id <> v_actor_id
                  AND rms.room_id IS NULL
            ),
            candidate_task_bindings AS MATERIALIZED (
                SELECT d.id AS document_id,
                       binding.work_item_id,
                       binding.tenant_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM candidate_docs d
                JOIN public.document_context_bindings binding
                  ON binding.document_id = d.id
                 AND binding.tenant_id = d.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'task'
                WHERE d.owner_actor_id <> v_actor_id
            ),
            raw_grants AS (
                SELECT d.id AS document_id, 4 AS role_rank
                FROM candidate_docs d
                WHERE d.owner_actor_id = v_actor_id

                UNION ALL

                SELECT d.id AS document_id, 4 AS role_rank
                FROM candidate_docs d
                JOIN public.agent_registrations reg
                  ON reg.actor_id = d.owner_actor_id
                 AND reg.tenant_id = d.tenant_id
                WHERE d.owner_actor_id <> v_actor_id
                  AND d.owner_actor_kind = 'agent'
                  AND COALESCE(
                      reg.user_artifact_owner_actor_id,
                      reg.represented_human_actor_id,
                      reg.created_by_actor_id
                  ) = v_actor_id

                UNION ALL

                SELECT d.id AS document_id,
                       CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM candidate_docs d
                JOIN public.document_direct_collaborators collab
                  ON collab.document_id = d.id
                 AND collab.target_actor_id = v_actor_id
                 AND collab.tenant_id = d.tenant_id
                 AND collab.status = 'active'
                WHERE d.owner_actor_id <> v_actor_id

                UNION ALL

                SELECT crb.document_id,
                       CASE crb.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM candidate_room_bindings crb

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                WHERE item.created_by_actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_assignments assignment
                  ON assignment.work_item_id = item.id
                 AND assignment.tenant_id = item.tenant_id
                 AND assignment.actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_description_references reference
                  ON reference.work_item_id = item.id
                 AND reference.tenant_id = item.tenant_id
                 AND reference.actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_comment_references reference
                  ON reference.work_item_id = item.id
                 AND reference.tenant_id = item.tenant_id
                 AND reference.actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_access_grants grant_row
                  ON grant_row.work_item_id = item.id
                 AND grant_row.tenant_id = item.tenant_id
                 AND grant_row.actor_id = v_actor_id

                UNION ALL

                SELECT d.id AS document_id,
                       CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
                FROM candidate_docs d
                JOIN public.document_context_bindings binding
                  ON binding.document_id = d.id
                 AND binding.tenant_id = d.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind IN ('wiki_source', 'wiki_page')
                JOIN public.personal_wikis wiki
                  ON wiki.id = binding.wiki_id
                 AND wiki.tenant_id = binding.tenant_id
                 AND wiki.deleted_at IS NULL
                 AND wiki.owner_actor_id = v_actor_id
                WHERE d.owner_actor_id <> v_actor_id
            ),
            granted AS (
                SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
                FROM raw_grants rg
                GROUP BY rg.document_id
            ),
            wiki_pages AS (
                SELECT DISTINCT page.document_id
                FROM public.document_context_bindings page
                WHERE page.tenant_id = v_tenant_id
                  AND page.binding_kind = 'wiki_page'
                  AND page.document_id = ANY(p_document_ids)
            )
            SELECT d.id,
                   v_tenant_id,
                   v_actor_id,
                   v_actor_kind,
                   v_actor_display_name,
                   true,
                   (wp.document_id IS NULL) AND g.role_rank >= 2,
                   (wp.document_id IS NULL) AND g.role_rank >= 3,
                   true,
                   CASE
                       WHEN wp.document_id IS NOT NULL THEN 'viewer'
                       WHEN g.role_rank = 4 THEN 'owner'
                       WHEN g.role_rank = 3 THEN 'manager'
                       WHEN g.role_rank = 2 THEN 'editor'
                       ELSE 'viewer'
                   END,
                   CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                       'schema_version', 2,
                       'source_id', 'owner:' || d.id,
                       'source_version', 1,
                       'source_kind', 'owner',
                       'status', 'active',
                       'role', 'owner',
                       'grantor_actor_id', d.owner_actor_id,
                       'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                       'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                       'created_at', d.created_at,
                       'updated_at', d.updated_at
                   ))
                   ELSE '[]'::jsonb END
            FROM granted g
            JOIN candidate_docs d
              ON d.id = g.document_id
            LEFT JOIN wiki_pages wp
              ON wp.document_id = d.id;
        ELSE
            RETURN QUERY
            WITH candidate_docs AS MATERIALIZED (
                SELECT d.id,
                       d.tenant_id,
                       d.owner_actor_id,
                       d.owner_actor_kind,
                       d.created_at,
                       d.updated_at
                FROM (
                    SELECT DISTINCT req_id
                    FROM unnest(p_document_ids) AS req(req_id)
                    WHERE req_id IS NOT NULL
                ) req
                JOIN public.documents d
                  ON d.id = req.req_id
                 AND d.tenant_id = v_tenant_id
                 AND d.status = 'active'
            ),
            candidate_room_bindings AS MATERIALIZED (
                SELECT d.id AS document_id,
                       d.owner_actor_kind,
                       binding.id AS binding_id,
                       binding.tenant_id,
                       binding.room_id,
                       binding.role,
                       binding.access_epoch,
                       binding.updated_at AS binding_updated_at
                FROM candidate_docs d
                JOIN public.document_context_bindings binding
                  ON binding.document_id = d.id
                 AND binding.tenant_id = d.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'room'
                JOIN public.rooms room
                  ON room.id = binding.room_id
                 AND room.tenant_id = binding.tenant_id
                 AND room.deleted_at IS NULL
                 AND room.deletion_started_at IS NULL
                 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
                JOIN public.rooms access_room
                  ON access_room.id = COALESCE(room.parent_room_id, room.id)
                 AND access_room.tenant_id = binding.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                JOIN public.active_room_members member
                  ON member.room_id = access_room.id
                 AND member.actor_id = v_actor_id
                 AND member.tenant_id = binding.tenant_id
                LEFT JOIN public.room_member_states rms
                  ON rms.room_id = access_room.id
                 AND rms.actor_id = v_actor_id
                 AND rms.participation_epoch_id = member.membership_epoch_id
                 AND rms.left_at IS NOT NULL
                WHERE d.owner_actor_id <> v_actor_id
                  AND rms.room_id IS NULL
            ),
            canceled_inbox_candidates AS MATERIALIZED (
                SELECT DISTINCT ari.source_message_id AS message_id
                FROM public.agent_runtime_inputs ari
                WHERE EXISTS (SELECT 1 FROM candidate_room_bindings)
                  AND ari.source_kind = 'inbox'
                  AND ari.source_message_id IS NOT NULL
                  AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
            ),
            withdrawn_message_ids AS MATERIALIZED (
                SELECT c.message_id
                FROM canceled_inbox_candidates c
                LEFT JOIN public.agent_runtime_inputs rem
                  ON rem.source_kind = 'inbox'
                 AND rem.source_message_id = c.message_id
                 AND (rem.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
                WHERE rem.source_message_id IS NULL
            ),
            withdrawn_candidate_bindings AS MATERIALIZED (
                SELECT DISTINCT ON (b.binding_id)
                       b.binding_id,
                       b.tenant_id,
                       b.room_id,
                       b.document_id,
                       b.role,
                       b.access_epoch,
                       b.binding_updated_at,
                       b.owner_actor_kind,
                       m.id AS message_id,
                       m.created_at AS message_created_at
                FROM withdrawn_message_ids wmi
                JOIN public.messages m
                  ON m.id = wmi.message_id
                 AND m.tenant_id = v_tenant_id
                JOIN public.rooms mr
                  ON mr.id = m.room_id
                 AND mr.tenant_id = m.tenant_id
                CROSS JOIN LATERAL (
                    SELECT elem->>'document_id' AS document_id
                    FROM jsonb_array_elements(m.attachments) elem
                    WHERE m.attachments <> '[]'::jsonb
                      AND COALESCE(elem->>'document_id', '') <> ''
                    UNION
                    SELECT seg->>'document_id' AS document_id
                    FROM jsonb_array_elements(m.segments) seg
                    WHERE COALESCE(seg->>'document_id', '') <> ''
                ) doc_ref
                JOIN candidate_room_bindings b
                  ON b.document_id = doc_ref.document_id
                 AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
                ORDER BY b.binding_id, m.created_at ASC, m.id ASC
            ),
            withdrawn_binding_rooms AS MATERIALIZED (
                SELECT wcb.binding_id,
                       wcb.tenant_id,
                       wcb.room_id,
                       wcb.document_id,
                       wcb.message_id,
                       sr.id AS scope_room_id
                FROM withdrawn_candidate_bindings wcb
                JOIN public.rooms sr
                  ON sr.tenant_id = wcb.tenant_id
                 AND (sr.id = wcb.room_id OR sr.parent_room_id = wcb.room_id)
            ),
            withdrawn_upload_bindings AS MATERIALIZED (
                SELECT DISTINCT wbr.binding_id
                FROM withdrawn_binding_rooms wbr
                JOIN public.room_events upload_evt
                  ON upload_evt.tenant_id = wbr.tenant_id
                 AND upload_evt.room_id = wbr.scope_room_id
                 AND upload_evt.event_type = 'document.created'
                 AND upload_evt.resource_id = wbr.document_id
            ),
            withdrawn_doc_events AS MATERIALIZED (
                SELECT wcb.binding_id,
                       MAX(de.sequence) FILTER (
                           WHERE de.event_type = 'document.binding_updated'
                             AND de.resource_kind = 'binding_context'
                             AND de.resource_id LIKE ('room_standalone:' || wcb.room_id || '|%')
                       ) AS max_standalone_seq,
                       MAX(de.sequence) FILTER (
                           WHERE de.event_type = 'document.trashed'
                              OR (de.event_type = 'document.binding_updated'
                                  AND de.resource_kind = 'binding_context'
                                  AND de.resource_id LIKE ('room_removed:' || wcb.room_id || '|%'))
                       ) AS max_revocation_seq,
                       bool_or(de.event_type = 'document.created' AND de.occurred_at < wcb.message_created_at) AS has_created_before_msg,
                       bool_or(
                           de.event_type = 'document.binding_updated'
                           AND de.resource_kind = 'binding_context'
                           AND de.resource_id LIKE ('room_message_attachment:' || wcb.room_id || '|%')
                       ) AS has_msg_bind,
                       bool_or(de.event_type = 'document.trashed') AS has_trashed
                FROM withdrawn_candidate_bindings wcb
                JOIN public.document_events de
                  ON de.tenant_id = wcb.tenant_id
                 AND de.document_id = wcb.document_id
                 AND de.event_type IN ('document.binding_updated', 'document.trashed', 'document.created')
                GROUP BY wcb.binding_id
            ),
            kept_withdrawn_bindings AS MATERIALIZED (
                SELECT DISTINCT wbr.binding_id
                FROM withdrawn_binding_rooms wbr
                JOIN public.messages vm
                  ON vm.tenant_id = wbr.tenant_id
                 AND vm.room_id = wbr.scope_room_id
                 AND vm.id <> wbr.message_id
                 AND ((vm.attachments <> '[]'::jsonb AND vm.attachments @> jsonb_build_array(jsonb_build_object('document_id', wbr.document_id)))
                      OR vm.segments @> jsonb_build_array(jsonb_build_object('document_id', wbr.document_id)))
                LEFT JOIN withdrawn_message_ids vm_w ON vm_w.message_id = vm.id
                WHERE vm_w.message_id IS NULL
                UNION
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                WHERE wcb.role = 'viewer'
                UNION
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                JOIN withdrawn_doc_events wde ON wde.binding_id = wcb.binding_id
                LEFT JOIN withdrawn_upload_bindings wub ON wub.binding_id = wcb.binding_id
                WHERE (wde.max_standalone_seq IS NOT NULL AND wde.max_standalone_seq >= COALESCE(wde.max_revocation_seq, 0))
                   OR (
                       (wcb.role = 'editor' OR wcb.owner_actor_kind = 'agent')
                       AND wcb.access_epoch = 1
                       AND wcb.binding_updated_at < wcb.message_created_at
                       AND COALESCE(wde.has_created_before_msg, false)
                       AND wub.binding_id IS NULL
                       AND NOT COALESCE(wde.has_msg_bind, false)
                       AND NOT COALESCE(wde.has_trashed, false)
                   )
            ),
            suppressed_room_bindings AS MATERIALIZED (
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                LEFT JOIN kept_withdrawn_bindings kb ON kb.binding_id = wcb.binding_id
                WHERE kb.binding_id IS NULL
            ),
            candidate_task_bindings AS MATERIALIZED (
                SELECT d.id AS document_id,
                       binding.work_item_id,
                       binding.tenant_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM candidate_docs d
                JOIN public.document_context_bindings binding
                  ON binding.document_id = d.id
                 AND binding.tenant_id = d.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'task'
                WHERE d.owner_actor_id <> v_actor_id
            ),
            raw_grants AS (
                SELECT d.id AS document_id, 4 AS role_rank
                FROM candidate_docs d
                WHERE d.owner_actor_id = v_actor_id

                UNION ALL

                SELECT d.id AS document_id, 4 AS role_rank
                FROM candidate_docs d
                JOIN public.agent_registrations reg
                  ON reg.actor_id = d.owner_actor_id
                 AND reg.tenant_id = d.tenant_id
                WHERE d.owner_actor_id <> v_actor_id
                  AND d.owner_actor_kind = 'agent'
                  AND COALESCE(
                      reg.user_artifact_owner_actor_id,
                      reg.represented_human_actor_id,
                      reg.created_by_actor_id
                  ) = v_actor_id

                UNION ALL

                SELECT d.id AS document_id,
                       CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM candidate_docs d
                JOIN public.document_direct_collaborators collab
                  ON collab.document_id = d.id
                 AND collab.target_actor_id = v_actor_id
                 AND collab.tenant_id = d.tenant_id
                 AND collab.status = 'active'
                WHERE d.owner_actor_id <> v_actor_id

                UNION ALL

                SELECT crb.document_id,
                       CASE crb.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM candidate_room_bindings crb
                LEFT JOIN suppressed_room_bindings srb
                  ON srb.binding_id = crb.binding_id
                WHERE srb.binding_id IS NULL

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                WHERE item.created_by_actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_assignments assignment
                  ON assignment.work_item_id = item.id
                 AND assignment.tenant_id = item.tenant_id
                 AND assignment.actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_description_references reference
                  ON reference.work_item_id = item.id
                 AND reference.tenant_id = item.tenant_id
                 AND reference.actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_comment_references reference
                  ON reference.work_item_id = item.id
                 AND reference.tenant_id = item.tenant_id
                 AND reference.actor_id = v_actor_id

                UNION ALL

                SELECT tb.document_id, tb.role_rank
                FROM candidate_task_bindings tb
                JOIN public.work_items item
                  ON item.id = tb.work_item_id
                 AND item.tenant_id = tb.tenant_id
                JOIN public.work_item_access_grants grant_row
                  ON grant_row.work_item_id = item.id
                 AND grant_row.tenant_id = item.tenant_id
                 AND grant_row.actor_id = v_actor_id

                UNION ALL

                SELECT d.id AS document_id,
                       CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
                FROM candidate_docs d
                JOIN public.document_context_bindings binding
                  ON binding.document_id = d.id
                 AND binding.tenant_id = d.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind IN ('wiki_source', 'wiki_page')
                JOIN public.personal_wikis wiki
                  ON wiki.id = binding.wiki_id
                 AND wiki.tenant_id = binding.tenant_id
                 AND wiki.deleted_at IS NULL
                 AND wiki.owner_actor_id = v_actor_id
                WHERE d.owner_actor_id <> v_actor_id
            ),
            granted AS (
                SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
                FROM raw_grants rg
                GROUP BY rg.document_id
            ),
            tenant_captures AS MATERIALIZED (
                SELECT cap.id AS capture_id, cap.tenant_id, cap.room_id,
                       cap.created_by_actor_id, cap.created_at, cap.hidden_at,
                       cap.transcript_document_id, cap.document_id, cap.source_audio_document_id
                FROM public.capture_sessions cap
                WHERE cap.tenant_id = v_tenant_id
                  AND (
                      cap.transcript_document_id = ANY(p_document_ids)
                      OR cap.document_id = ANY(p_document_ids)
                      OR cap.source_audio_document_id = ANY(p_document_ids)
                  )
            ),
            capture_rooms AS MATERIALIZED (
                SELECT tc.capture_id, tc.tenant_id, tc.room_id,
                       tc.created_at, access_room.id AS access_room_id,
                       (
                           tc.created_by_actor_id = v_actor_id
                           AND (
                               access_room.direct_human_actor_id = v_actor_id
                               OR access_room.channel_human_actor_id = v_actor_id
                               OR (access_room.side_chat_kind = 'btw' AND access_room.owner_human_actor_id = v_actor_id)
                           )
                       ) AS is_personal_creator,
                       membership.membership_epoch_id,
                       membership.joined_at,
                       COALESCE(parent_floor.floor_room_seq, 0::bigint) AS parent_floor_seq,
                       COALESCE(room_floor.floor_room_seq, 0::bigint) AS room_floor_seq
                FROM tenant_captures tc
                JOIN public.rooms room
                  ON room.id = tc.room_id
                 AND room.tenant_id = tc.tenant_id
                 AND room.deleted_at IS NULL
                 AND room.deletion_started_at IS NULL
                 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
                JOIN public.rooms access_room
                  ON access_room.id = COALESCE(room.parent_room_id, room.id)
                 AND access_room.tenant_id = room.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_members membership
                  ON membership.tenant_id = tc.tenant_id
                 AND membership.room_id = access_room.id
                 AND membership.actor_id = v_actor_id
                LEFT JOIN public.room_membership_event_floors parent_floor
                  ON parent_floor.membership_epoch_id = membership.membership_epoch_id
                 AND parent_floor.room_id = access_room.id
                LEFT JOIN public.room_membership_event_floors room_floor
                  ON room_floor.membership_epoch_id = membership.membership_epoch_id
                 AND room_floor.room_id = room.id
                WHERE tc.hidden_at IS NULL
            ),
            capture_member_states AS (
                SELECT rms.room_id,
                       bool_or(rms.left_at IS NOT NULL AND (cr.membership_epoch_id IS NULL OR rms.participation_epoch_id IS NULL OR rms.participation_epoch_id = cr.membership_epoch_id)) AS departed_personal,
                       bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id = cr.membership_epoch_id) AS departed_member,
                       bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id IS DISTINCT FROM cr.membership_epoch_id) AS had_prior_departure
                FROM (SELECT DISTINCT cr0.access_room_id, cr0.membership_epoch_id FROM capture_rooms cr0) cr
                JOIN public.room_member_states rms
                  ON rms.room_id = cr.access_room_id
                 AND rms.actor_id = v_actor_id
                GROUP BY rms.room_id
            ),
            capture_rejoin_events AS (
                SELECT ev.room_id,
                       bool_or(
                           (ev.event_type = 'room.member.removed' AND ev.room_seq <= cr.parent_floor_seq)
                           OR (ev.event_type = 'room.participation.changed' AND ev.payload ->> 'status' = 'left' AND ev.room_seq <= cr.parent_floor_seq)
                       ) AS had_prior_exit,
                       COUNT(*) FILTER (WHERE ev.event_type = 'room.member.added') > 1 AS had_multi_add
                FROM (
                    SELECT DISTINCT cr0.access_room_id, cr0.tenant_id, cr0.parent_floor_seq
                    FROM capture_rooms cr0
                    WHERE cr0.membership_epoch_id IS NOT NULL
                      AND (cr0.parent_floor_seq > 0 OR cr0.room_floor_seq > 0)
                ) cr
                JOIN public.room_events ev
                  ON ev.room_id = cr.access_room_id
                 AND ev.tenant_id = cr.tenant_id
                 AND ev.resource_id = v_actor_id
                 AND ev.event_type IN ('room.member.removed', 'room.participation.changed', 'room.member.added')
                GROUP BY ev.room_id
            ),
            capture_starting_seq AS (
                SELECT cr.capture_id, MIN(cap_ev.room_seq) AS starting_room_seq
                FROM (
                    SELECT DISTINCT cr0.capture_id, cr0.room_id, cr0.tenant_id
                    FROM capture_rooms cr0
                    WHERE cr0.membership_epoch_id IS NOT NULL
                      AND cr0.room_floor_seq > 0
                ) cr
                JOIN public.room_events cap_ev
                  ON cap_ev.room_id = cr.room_id
                 AND cap_ev.tenant_id = cr.tenant_id
                 AND cap_ev.event_type = 'capture.session.changed'
                 AND cap_ev.payload ->> 'status' = 'starting'
                 AND cap_ev.resource_id = cr.capture_id
                GROUP BY cr.capture_id
            ),
            allowed_captures AS (
                SELECT cr.capture_id
                FROM capture_rooms cr
                LEFT JOIN capture_member_states cms ON cms.room_id = cr.access_room_id
                LEFT JOIN capture_rejoin_events cre ON cre.room_id = cr.access_room_id
                LEFT JOIN capture_starting_seq css ON css.capture_id = cr.capture_id
                WHERE (cr.is_personal_creator AND NOT COALESCE(cms.departed_personal, false))
                   OR (
                       cr.membership_epoch_id IS NOT NULL
                       AND NOT COALESCE(cms.departed_member, false)
                       AND (
                           (cr.parent_floor_seq = 0 AND cr.room_floor_seq = 0)
                           OR NOT (
                               COALESCE(cms.had_prior_departure, false)
                               OR COALESCE(cre.had_prior_exit, false)
                               OR COALESCE(cre.had_multi_add, false)
                           )
                           OR (
                               CASE
                                   WHEN cr.room_floor_seq > 0 THEN
                                       CASE
                                           WHEN css.starting_room_seq IS NOT NULL THEN css.starting_room_seq > cr.room_floor_seq
                                           ELSE cr.created_at >= cr.joined_at
                                       END
                                   ELSE cr.created_at >= cr.joined_at
                               END
                           )
                       )
                   )
            ),
            blocked_capture_docs AS (
                SELECT DISTINCT doc_ids.document_id
                FROM tenant_captures tc
                LEFT JOIN allowed_captures ac ON ac.capture_id = tc.capture_id
                CROSS JOIN LATERAL (
                    VALUES (tc.transcript_document_id), (tc.document_id), (tc.source_audio_document_id)
                ) AS doc_ids(document_id)
                WHERE ac.capture_id IS NULL
                  AND doc_ids.document_id IS NOT NULL
            ),
            wiki_pages AS (
                SELECT DISTINCT page.document_id
                FROM public.document_context_bindings page
                WHERE page.tenant_id = v_tenant_id
                  AND page.binding_kind = 'wiki_page'
                  AND page.document_id = ANY(p_document_ids)
            )
            SELECT d.id,
                   v_tenant_id,
                   v_actor_id,
                   v_actor_kind,
                   v_actor_display_name,
                   true,
                   (wp.document_id IS NULL) AND g.role_rank >= 2,
                   (wp.document_id IS NULL) AND g.role_rank >= 3,
                   true,
                   CASE
                       WHEN wp.document_id IS NOT NULL THEN 'viewer'
                       WHEN g.role_rank = 4 THEN 'owner'
                       WHEN g.role_rank = 3 THEN 'manager'
                       WHEN g.role_rank = 2 THEN 'editor'
                       ELSE 'viewer'
                   END,
                   CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                       'schema_version', 2,
                       'source_id', 'owner:' || d.id,
                       'source_version', 1,
                       'source_kind', 'owner',
                       'status', 'active',
                       'role', 'owner',
                       'grantor_actor_id', d.owner_actor_id,
                       'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                       'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                       'created_at', d.created_at,
                       'updated_at', d.updated_at
                   ))
                   ELSE '[]'::jsonb END
            FROM granted g
            JOIN candidate_docs d
              ON d.id = g.document_id
            LEFT JOIN wiki_pages wp
              ON wp.document_id = d.id
            LEFT JOIN blocked_capture_docs bcd
              ON bcd.document_id = d.id
            WHERE bcd.document_id IS NULL;
        END IF;
    ELSE
        IF NOT v_has_canceled_inbox AND NOT v_has_captures THEN
            RETURN QUERY
            WITH requested_ids AS (
                SELECT DISTINCT req_id
                FROM unnest(p_document_ids) AS req(req_id)
                WHERE req_id IS NOT NULL
            ),
            owned_agents AS (
                SELECT reg.actor_id
                FROM public.agent_registrations reg
                WHERE reg.tenant_id = v_tenant_id
                  AND COALESCE(
                      reg.user_artifact_owner_actor_id,
                      reg.represented_human_actor_id,
                      reg.created_by_actor_id
                  ) = v_actor_id
            ),
            participating_root_rooms AS MATERIALIZED (
                SELECT access_room.id AS root_room_id
                FROM public.active_room_members member
                JOIN public.rooms access_room
                  ON access_room.id = member.room_id
                 AND access_room.tenant_id = member.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_member_states rms
                  ON rms.room_id = access_room.id
                 AND rms.actor_id = v_actor_id
                 AND rms.participation_epoch_id = member.membership_epoch_id
                 AND rms.left_at IS NOT NULL
                WHERE member.actor_id = v_actor_id
                  AND member.tenant_id = v_tenant_id
                  AND rms.room_id IS NULL
            ),
            participating_rooms AS MATERIALIZED (
                SELECT prr.root_room_id AS room_id
                FROM participating_root_rooms prr
                UNION ALL
                SELECT child.id AS room_id
                FROM participating_root_rooms prr
                JOIN public.rooms child
                  ON child.parent_room_id = prr.root_room_id
                 AND child.tenant_id = v_tenant_id
                 AND child.deleted_at IS NULL
                 AND child.deletion_started_at IS NULL
                 AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = v_actor_id)
            ),
            accessible_tasks AS (
                SELECT assignment.work_item_id
                FROM public.work_item_assignments assignment
                WHERE assignment.actor_id = v_actor_id
                  AND assignment.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_description_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_comment_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT grant_row.work_item_id
                FROM public.work_item_access_grants grant_row
                WHERE grant_row.actor_id = v_actor_id
                  AND grant_row.tenant_id = v_tenant_id
            ),
            raw_grants AS (
                SELECT d.id AS document_id, 4 AS role_rank
                FROM public.documents d
                WHERE d.tenant_id = v_tenant_id
                  AND d.owner_actor_id = v_actor_id
                  AND d.status = 'active'

                UNION ALL

                SELECT d.id AS document_id, 4 AS role_rank
                FROM owned_agents oa
                JOIN public.documents d
                  ON d.tenant_id = v_tenant_id
                 AND d.owner_actor_id = oa.actor_id
                 AND d.status = 'active'
                 AND d.owner_actor_kind = 'agent'

                UNION ALL

                SELECT collab.document_id,
                       CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_direct_collaborators collab
                WHERE collab.target_actor_id = v_actor_id
                  AND collab.tenant_id = v_tenant_id
                  AND collab.status = 'active'

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM participating_rooms pr
                JOIN public.document_context_bindings binding
                  ON binding.room_id = pr.room_id
                 AND binding.tenant_id = v_tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'room'

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_context_bindings binding
                JOIN public.work_items item
                  ON item.id = binding.work_item_id
                 AND item.tenant_id = binding.tenant_id
                WHERE binding.tenant_id = v_tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind = 'task'
                  AND item.created_by_actor_id = v_actor_id

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM accessible_tasks ta
                JOIN public.work_items item
                  ON item.id = ta.work_item_id
                 AND item.tenant_id = v_tenant_id
                JOIN public.document_context_bindings binding
                  ON binding.work_item_id = item.id
                 AND binding.tenant_id = item.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'task'

                UNION ALL

                SELECT binding.document_id,
                       CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
                FROM public.personal_wikis wiki
                JOIN public.document_context_bindings binding
                  ON binding.wiki_id = wiki.id
                 AND binding.tenant_id = wiki.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind IN ('wiki_source', 'wiki_page')
                WHERE wiki.tenant_id = v_tenant_id
                  AND wiki.owner_actor_id = v_actor_id
                  AND wiki.deleted_at IS NULL
            ),
            granted AS (
                SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
                FROM raw_grants rg
                JOIN requested_ids req ON req.req_id = rg.document_id
                GROUP BY rg.document_id
            ),
            wiki_pages AS (
                SELECT DISTINCT page.document_id
                FROM public.document_context_bindings page
                WHERE page.tenant_id = v_tenant_id
                  AND page.binding_kind = 'wiki_page'
            )
            SELECT d.id,
                   v_tenant_id,
                   v_actor_id,
                   v_actor_kind,
                   v_actor_display_name,
                   true,
                   (wp.document_id IS NULL) AND g.role_rank >= 2,
                   (wp.document_id IS NULL) AND g.role_rank >= 3,
                   true,
                   CASE
                       WHEN wp.document_id IS NOT NULL THEN 'viewer'
                       WHEN g.role_rank = 4 THEN 'owner'
                       WHEN g.role_rank = 3 THEN 'manager'
                       WHEN g.role_rank = 2 THEN 'editor'
                       ELSE 'viewer'
                   END,
                   CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                       'schema_version', 2,
                       'source_id', 'owner:' || d.id,
                       'source_version', 1,
                       'source_kind', 'owner',
                       'status', 'active',
                       'role', 'owner',
                       'grantor_actor_id', d.owner_actor_id,
                       'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                       'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                       'created_at', d.created_at,
                       'updated_at', d.updated_at
                   ))
                   ELSE '[]'::jsonb END
            FROM granted g
            JOIN public.documents d
              ON d.id = g.document_id
             AND d.tenant_id = v_tenant_id
             AND d.status = 'active'
            LEFT JOIN wiki_pages wp
              ON wp.document_id = d.id;
        ELSE
            RETURN QUERY
            WITH requested_ids AS (
                SELECT DISTINCT req_id
                FROM unnest(p_document_ids) AS req(req_id)
                WHERE req_id IS NOT NULL
            ),
            owned_agents AS (
                SELECT reg.actor_id
                FROM public.agent_registrations reg
                WHERE reg.tenant_id = v_tenant_id
                  AND COALESCE(
                      reg.user_artifact_owner_actor_id,
                      reg.represented_human_actor_id,
                      reg.created_by_actor_id
                  ) = v_actor_id
            ),
            participating_root_rooms AS MATERIALIZED (
                SELECT access_room.id AS root_room_id
                FROM public.active_room_members member
                JOIN public.rooms access_room
                  ON access_room.id = member.room_id
                 AND access_room.tenant_id = member.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_member_states rms
                  ON rms.room_id = access_room.id
                 AND rms.actor_id = v_actor_id
                 AND rms.participation_epoch_id = member.membership_epoch_id
                 AND rms.left_at IS NOT NULL
                WHERE member.actor_id = v_actor_id
                  AND member.tenant_id = v_tenant_id
                  AND rms.room_id IS NULL
            ),
            participating_rooms AS MATERIALIZED (
                SELECT prr.root_room_id AS room_id
                FROM participating_root_rooms prr
                UNION ALL
                SELECT child.id AS room_id
                FROM participating_root_rooms prr
                JOIN public.rooms child
                  ON child.parent_room_id = prr.root_room_id
                 AND child.tenant_id = v_tenant_id
                 AND child.deleted_at IS NULL
                 AND child.deletion_started_at IS NULL
                 AND (child.side_chat_kind <> 'btw' OR child.owner_human_actor_id = v_actor_id)
            ),
            canceled_inbox_candidates AS MATERIALIZED (
                SELECT DISTINCT ari.source_message_id AS message_id
                FROM public.agent_runtime_inputs ari
                WHERE EXISTS (SELECT 1 FROM participating_rooms)
                  AND ari.source_kind = 'inbox'
                  AND ari.source_message_id IS NOT NULL
                  AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
            ),
            withdrawn_message_ids AS MATERIALIZED (
                SELECT c.message_id
                FROM canceled_inbox_candidates c
                LEFT JOIN public.agent_runtime_inputs rem
                  ON rem.source_kind = 'inbox'
                 AND rem.source_message_id = c.message_id
                 AND (rem.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
                WHERE rem.source_message_id IS NULL
            ),
            withdrawn_candidate_bindings AS MATERIALIZED (
                SELECT DISTINCT ON (b.id)
                       b.id AS binding_id,
                       b.tenant_id,
                       b.room_id,
                       b.document_id,
                       b.role,
                       b.access_epoch,
                       b.updated_at AS binding_updated_at,
                       d.owner_actor_kind,
                       m.id AS message_id,
                       m.created_at AS message_created_at
                FROM withdrawn_message_ids wmi
                JOIN public.messages m
                  ON m.id = wmi.message_id
                 AND m.tenant_id = v_tenant_id
                JOIN public.rooms mr
                  ON mr.id = m.room_id
                 AND mr.tenant_id = m.tenant_id
                CROSS JOIN LATERAL (
                    SELECT elem->>'document_id' AS document_id
                    FROM jsonb_array_elements(m.attachments) elem
                    WHERE m.attachments <> '[]'::jsonb
                      AND COALESCE(elem->>'document_id', '') <> ''
                    UNION
                    SELECT seg->>'document_id' AS document_id
                    FROM jsonb_array_elements(m.segments) seg
                    WHERE COALESCE(seg->>'document_id', '') <> ''
                ) doc_ref
                JOIN public.document_context_bindings b
                  ON b.tenant_id = v_tenant_id
                 AND b.document_id = doc_ref.document_id
                 AND b.binding_kind = 'room'
                 AND b.status = 'active'
                 AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
                JOIN participating_rooms pr
                  ON pr.room_id = b.room_id
                JOIN public.documents d
                  ON d.id = b.document_id
                 AND d.tenant_id = b.tenant_id
                ORDER BY b.id, m.created_at ASC, m.id ASC
            ),
            withdrawn_binding_rooms AS MATERIALIZED (
                SELECT wcb.binding_id,
                       wcb.tenant_id,
                       wcb.room_id,
                       wcb.document_id,
                       wcb.message_id,
                       sr.id AS scope_room_id
                FROM withdrawn_candidate_bindings wcb
                JOIN public.rooms sr
                  ON sr.tenant_id = wcb.tenant_id
                 AND (sr.id = wcb.room_id OR sr.parent_room_id = wcb.room_id)
            ),
            withdrawn_upload_bindings AS MATERIALIZED (
                SELECT DISTINCT wbr.binding_id
                FROM withdrawn_binding_rooms wbr
                JOIN public.room_events upload_evt
                  ON upload_evt.tenant_id = wbr.tenant_id
                 AND upload_evt.room_id = wbr.scope_room_id
                 AND upload_evt.event_type = 'document.created'
                 AND upload_evt.resource_id = wbr.document_id
            ),
            withdrawn_doc_events AS MATERIALIZED (
                SELECT wcb.binding_id,
                       MAX(de.sequence) FILTER (
                           WHERE de.event_type = 'document.binding_updated'
                             AND de.resource_kind = 'binding_context'
                             AND de.resource_id LIKE ('room_standalone:' || wcb.room_id || '|%')
                       ) AS max_standalone_seq,
                       MAX(de.sequence) FILTER (
                           WHERE de.event_type = 'document.trashed'
                              OR (de.event_type = 'document.binding_updated'
                                  AND de.resource_kind = 'binding_context'
                                  AND de.resource_id LIKE ('room_removed:' || wcb.room_id || '|%'))
                       ) AS max_revocation_seq,
                       bool_or(de.event_type = 'document.created' AND de.occurred_at < wcb.message_created_at) AS has_created_before_msg,
                       bool_or(
                           de.event_type = 'document.binding_updated'
                           AND de.resource_kind = 'binding_context'
                           AND de.resource_id LIKE ('room_message_attachment:' || wcb.room_id || '|%')
                       ) AS has_msg_bind,
                       bool_or(de.event_type = 'document.trashed') AS has_trashed
                FROM withdrawn_candidate_bindings wcb
                JOIN public.document_events de
                  ON de.tenant_id = wcb.tenant_id
                 AND de.document_id = wcb.document_id
                 AND de.event_type IN ('document.binding_updated', 'document.trashed', 'document.created')
                GROUP BY wcb.binding_id
            ),
            kept_withdrawn_bindings AS MATERIALIZED (
                SELECT DISTINCT wbr.binding_id
                FROM withdrawn_binding_rooms wbr
                JOIN public.messages vm
                  ON vm.tenant_id = wbr.tenant_id
                 AND vm.room_id = wbr.scope_room_id
                 AND vm.id <> wbr.message_id
                 AND ((vm.attachments <> '[]'::jsonb AND vm.attachments @> jsonb_build_array(jsonb_build_object('document_id', wbr.document_id)))
                      OR vm.segments @> jsonb_build_array(jsonb_build_object('document_id', wbr.document_id)))
                LEFT JOIN withdrawn_message_ids vm_w ON vm_w.message_id = vm.id
                WHERE vm_w.message_id IS NULL
                UNION
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                WHERE wcb.role = 'viewer'
                UNION
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                JOIN withdrawn_doc_events wde ON wde.binding_id = wcb.binding_id
                LEFT JOIN withdrawn_upload_bindings wub ON wub.binding_id = wcb.binding_id
                WHERE (wde.max_standalone_seq IS NOT NULL AND wde.max_standalone_seq >= COALESCE(wde.max_revocation_seq, 0))
                   OR (
                       (wcb.role = 'editor' OR wcb.owner_actor_kind = 'agent')
                       AND wcb.access_epoch = 1
                       AND wcb.binding_updated_at < wcb.message_created_at
                       AND COALESCE(wde.has_created_before_msg, false)
                       AND wub.binding_id IS NULL
                       AND NOT COALESCE(wde.has_msg_bind, false)
                       AND NOT COALESCE(wde.has_trashed, false)
                   )
            ),
            suppressed_room_bindings AS MATERIALIZED (
                SELECT wcb.binding_id
                FROM withdrawn_candidate_bindings wcb
                LEFT JOIN kept_withdrawn_bindings kb ON kb.binding_id = wcb.binding_id
                WHERE kb.binding_id IS NULL
            ),
            accessible_tasks AS (
                SELECT assignment.work_item_id
                FROM public.work_item_assignments assignment
                WHERE assignment.actor_id = v_actor_id
                  AND assignment.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_description_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT reference.work_item_id
                FROM public.work_item_comment_references reference
                WHERE reference.actor_id = v_actor_id
                  AND reference.tenant_id = v_tenant_id
                UNION
                SELECT grant_row.work_item_id
                FROM public.work_item_access_grants grant_row
                WHERE grant_row.actor_id = v_actor_id
                  AND grant_row.tenant_id = v_tenant_id
            ),
            raw_grants AS (
                SELECT d.id AS document_id, 4 AS role_rank
                FROM public.documents d
                WHERE d.tenant_id = v_tenant_id
                  AND d.owner_actor_id = v_actor_id
                  AND d.status = 'active'

                UNION ALL

                SELECT d.id AS document_id, 4 AS role_rank
                FROM owned_agents oa
                JOIN public.documents d
                  ON d.tenant_id = v_tenant_id
                 AND d.owner_actor_id = oa.actor_id
                 AND d.status = 'active'
                 AND d.owner_actor_kind = 'agent'

                UNION ALL

                SELECT collab.document_id,
                       CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_direct_collaborators collab
                WHERE collab.target_actor_id = v_actor_id
                  AND collab.tenant_id = v_tenant_id
                  AND collab.status = 'active'

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM participating_rooms pr
                JOIN public.document_context_bindings binding
                  ON binding.room_id = pr.room_id
                 AND binding.tenant_id = v_tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'room'
                LEFT JOIN suppressed_room_bindings srb
                  ON srb.binding_id = binding.id
                WHERE srb.binding_id IS NULL

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM public.document_context_bindings binding
                JOIN public.work_items item
                  ON item.id = binding.work_item_id
                 AND item.tenant_id = binding.tenant_id
                WHERE binding.tenant_id = v_tenant_id
                  AND binding.status = 'active'
                  AND binding.binding_kind = 'task'
                  AND item.created_by_actor_id = v_actor_id

                UNION ALL

                SELECT binding.document_id,
                       CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
                FROM accessible_tasks ta
                JOIN public.work_items item
                  ON item.id = ta.work_item_id
                 AND item.tenant_id = v_tenant_id
                JOIN public.document_context_bindings binding
                  ON binding.work_item_id = item.id
                 AND binding.tenant_id = item.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind = 'task'

                UNION ALL

                SELECT binding.document_id,
                       CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
                FROM public.personal_wikis wiki
                JOIN public.document_context_bindings binding
                  ON binding.wiki_id = wiki.id
                 AND binding.tenant_id = wiki.tenant_id
                 AND binding.status = 'active'
                 AND binding.binding_kind IN ('wiki_source', 'wiki_page')
                WHERE wiki.tenant_id = v_tenant_id
                  AND wiki.owner_actor_id = v_actor_id
                  AND wiki.deleted_at IS NULL
            ),
            granted AS (
                SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
                FROM raw_grants rg
                JOIN requested_ids req ON req.req_id = rg.document_id
                GROUP BY rg.document_id
            ),
            tenant_captures AS MATERIALIZED (
                SELECT cap.id AS capture_id, cap.tenant_id, cap.room_id,
                       cap.created_by_actor_id, cap.created_at, cap.hidden_at,
                       cap.transcript_document_id, cap.document_id, cap.source_audio_document_id
                FROM public.capture_sessions cap
                WHERE cap.tenant_id = v_tenant_id
            ),
            capture_rooms AS MATERIALIZED (
                SELECT tc.capture_id, tc.tenant_id, tc.room_id,
                       tc.created_at, access_room.id AS access_room_id,
                       (
                           tc.created_by_actor_id = v_actor_id
                           AND (
                               access_room.direct_human_actor_id = v_actor_id
                               OR access_room.channel_human_actor_id = v_actor_id
                               OR (access_room.side_chat_kind = 'btw' AND access_room.owner_human_actor_id = v_actor_id)
                           )
                       ) AS is_personal_creator,
                       membership.membership_epoch_id,
                       membership.joined_at,
                       COALESCE(parent_floor.floor_room_seq, 0::bigint) AS parent_floor_seq,
                       COALESCE(room_floor.floor_room_seq, 0::bigint) AS room_floor_seq
                FROM tenant_captures tc
                JOIN public.rooms room
                  ON room.id = tc.room_id
                 AND room.tenant_id = tc.tenant_id
                 AND room.deleted_at IS NULL
                 AND room.deletion_started_at IS NULL
                 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
                JOIN public.rooms access_room
                  ON access_room.id = COALESCE(room.parent_room_id, room.id)
                 AND access_room.tenant_id = room.tenant_id
                 AND access_room.parent_room_id IS NULL
                 AND access_room.deleted_at IS NULL
                 AND access_room.deletion_started_at IS NULL
                 AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
                LEFT JOIN public.room_members membership
                  ON membership.tenant_id = tc.tenant_id
                 AND membership.room_id = access_room.id
                 AND membership.actor_id = v_actor_id
                LEFT JOIN public.room_membership_event_floors parent_floor
                  ON parent_floor.membership_epoch_id = membership.membership_epoch_id
                 AND parent_floor.room_id = access_room.id
                LEFT JOIN public.room_membership_event_floors room_floor
                  ON room_floor.membership_epoch_id = membership.membership_epoch_id
                 AND room_floor.room_id = room.id
                WHERE tc.hidden_at IS NULL
            ),
            capture_member_states AS (
                SELECT rms.room_id,
                       bool_or(rms.left_at IS NOT NULL AND (cr.membership_epoch_id IS NULL OR rms.participation_epoch_id IS NULL OR rms.participation_epoch_id = cr.membership_epoch_id)) AS departed_personal,
                       bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id = cr.membership_epoch_id) AS departed_member,
                       bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id IS DISTINCT FROM cr.membership_epoch_id) AS had_prior_departure
                FROM (SELECT DISTINCT cr0.access_room_id, cr0.membership_epoch_id FROM capture_rooms cr0) cr
                JOIN public.room_member_states rms
                  ON rms.room_id = cr.access_room_id
                 AND rms.actor_id = v_actor_id
                GROUP BY rms.room_id
            ),
            capture_rejoin_events AS (
                SELECT ev.room_id,
                       bool_or(
                           (ev.event_type = 'room.member.removed' AND ev.room_seq <= cr.parent_floor_seq)
                           OR (ev.event_type = 'room.participation.changed' AND ev.payload ->> 'status' = 'left' AND ev.room_seq <= cr.parent_floor_seq)
                       ) AS had_prior_exit,
                       COUNT(*) FILTER (WHERE ev.event_type = 'room.member.added') > 1 AS had_multi_add
                FROM (
                    SELECT DISTINCT cr0.access_room_id, cr0.tenant_id, cr0.parent_floor_seq
                    FROM capture_rooms cr0
                    WHERE cr0.membership_epoch_id IS NOT NULL
                      AND (cr0.parent_floor_seq > 0 OR cr0.room_floor_seq > 0)
                ) cr
                JOIN public.room_events ev
                  ON ev.room_id = cr.access_room_id
                 AND ev.tenant_id = cr.tenant_id
                 AND ev.resource_id = v_actor_id
                 AND ev.event_type IN ('room.member.removed', 'room.participation.changed', 'room.member.added')
                GROUP BY ev.room_id
            ),
            capture_starting_seq AS (
                SELECT cr.capture_id, MIN(cap_ev.room_seq) AS starting_room_seq
                FROM (
                    SELECT DISTINCT cr0.capture_id, cr0.room_id, cr0.tenant_id
                    FROM capture_rooms cr0
                    WHERE cr0.membership_epoch_id IS NOT NULL
                      AND cr0.room_floor_seq > 0
                ) cr
                JOIN public.room_events cap_ev
                  ON cap_ev.room_id = cr.room_id
                 AND cap_ev.tenant_id = cr.tenant_id
                 AND cap_ev.event_type = 'capture.session.changed'
                 AND cap_ev.payload ->> 'status' = 'starting'
                 AND cap_ev.resource_id = cr.capture_id
                GROUP BY cr.capture_id
            ),
            allowed_captures AS (
                SELECT cr.capture_id
                FROM capture_rooms cr
                LEFT JOIN capture_member_states cms ON cms.room_id = cr.access_room_id
                LEFT JOIN capture_rejoin_events cre ON cre.room_id = cr.access_room_id
                LEFT JOIN capture_starting_seq css ON css.capture_id = cr.capture_id
                WHERE (cr.is_personal_creator AND NOT COALESCE(cms.departed_personal, false))
                   OR (
                       cr.membership_epoch_id IS NOT NULL
                       AND NOT COALESCE(cms.departed_member, false)
                       AND (
                           (cr.parent_floor_seq = 0 AND cr.room_floor_seq = 0)
                           OR NOT (
                               COALESCE(cms.had_prior_departure, false)
                               OR COALESCE(cre.had_prior_exit, false)
                               OR COALESCE(cre.had_multi_add, false)
                           )
                           OR (
                               CASE
                                   WHEN cr.room_floor_seq > 0 THEN
                                       CASE
                                           WHEN css.starting_room_seq IS NOT NULL THEN css.starting_room_seq > cr.room_floor_seq
                                           ELSE cr.created_at >= cr.joined_at
                                       END
                                   ELSE cr.created_at >= cr.joined_at
                               END
                           )
                       )
                   )
            ),
            blocked_capture_docs AS (
                SELECT DISTINCT doc_ids.document_id
                FROM tenant_captures tc
                LEFT JOIN allowed_captures ac ON ac.capture_id = tc.capture_id
                CROSS JOIN LATERAL (
                    VALUES (tc.transcript_document_id), (tc.document_id), (tc.source_audio_document_id)
                ) AS doc_ids(document_id)
                WHERE ac.capture_id IS NULL
                  AND doc_ids.document_id IS NOT NULL
            ),
            wiki_pages AS (
                SELECT DISTINCT page.document_id
                FROM public.document_context_bindings page
                WHERE page.tenant_id = v_tenant_id
                  AND page.binding_kind = 'wiki_page'
            )
            SELECT d.id,
                   v_tenant_id,
                   v_actor_id,
                   v_actor_kind,
                   v_actor_display_name,
                   true,
                   (wp.document_id IS NULL) AND g.role_rank >= 2,
                   (wp.document_id IS NULL) AND g.role_rank >= 3,
                   true,
                   CASE
                       WHEN wp.document_id IS NOT NULL THEN 'viewer'
                       WHEN g.role_rank = 4 THEN 'owner'
                       WHEN g.role_rank = 3 THEN 'manager'
                       WHEN g.role_rank = 2 THEN 'editor'
                       ELSE 'viewer'
                   END,
                   CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                       'schema_version', 2,
                       'source_id', 'owner:' || d.id,
                       'source_version', 1,
                       'source_kind', 'owner',
                       'status', 'active',
                       'role', 'owner',
                       'grantor_actor_id', d.owner_actor_id,
                       'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                       'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                       'created_at', d.created_at,
                       'updated_at', d.updated_at
                   ))
                   ELSE '[]'::jsonb END
            FROM granted g
            JOIN public.documents d
              ON d.id = g.document_id
             AND d.tenant_id = v_tenant_id
             AND d.status = 'active'
            LEFT JOIN wiki_pages wp
              ON wp.document_id = d.id
            LEFT JOIN blocked_capture_docs bcd
              ON bcd.document_id = d.id
            WHERE bcd.document_id IS NULL;
        END IF;
    END IF;
END;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.resolve_human_document_access_v2(p_account_id text, p_document_id text)
RETURNS TABLE(
    tenant_id text,
    actor_id text,
    actor_kind text,
    actor_display_name text,
    can_read boolean,
    can_write boolean,
    can_manage boolean,
    can_comment boolean,
    content_role text,
    access_sources jsonb
)
    LANGUAGE sql STABLE
    AS $$
WITH target_doc AS MATERIALIZED (
    SELECT document.id,
           document.tenant_id,
           document.owner_actor_id,
           document.owner_actor_kind,
           document.created_at,
           document.updated_at,
           principal.id AS actor_id,
           principal.kind AS actor_kind,
           principal.display_name AS actor_display_name,
           principal.account_id AS actor_account_id
    FROM documents document
    JOIN public.actors principal
      ON principal.account_id = p_account_id
     AND principal.kind = 'human'
     AND principal.tenant_id = document.tenant_id
     AND NOT EXISTS (
         SELECT 1
         FROM public.enterprise_memberships em
         WHERE em.tenant_id = principal.tenant_id
           AND em.actor_id = principal.id
           AND em.status <> 'active'
     )
     AND NOT EXISTS (
         SELECT 1
         FROM public.enterprise_memberships em
         WHERE em.tenant_id = principal.tenant_id
           AND principal.account_id IS NOT NULL
           AND em.account_id = principal.account_id
           AND em.status <> 'active'
     )
    WHERE document.id = p_document_id
      AND document.status = 'active'
), canceled_inbox_candidates AS MATERIALIZED (
    SELECT DISTINCT ari.source_message_id AS message_id
    FROM public.agent_runtime_inputs ari
    WHERE EXISTS (SELECT 1 FROM target_doc)
      AND ari.source_kind = 'inbox'
      AND ari.source_message_id IS NOT NULL
      AND ari.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
), withdrawn_message_ids AS MATERIALIZED (
    SELECT c.message_id
    FROM canceled_inbox_candidates c
    LEFT JOIN public.agent_runtime_inputs rem
      ON rem.source_kind = 'inbox'
     AND rem.source_message_id = c.message_id
     AND (rem.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
    WHERE rem.source_message_id IS NULL
), withdrawn_candidate_bindings AS MATERIALIZED (
    SELECT DISTINCT ON (b.id)
           b.id AS binding_id,
           b.tenant_id,
           b.room_id,
           b.document_id,
           b.role,
           b.access_epoch,
           b.updated_at AS binding_updated_at,
           td.owner_actor_kind,
           m.id AS message_id,
           m.created_at AS message_created_at
    FROM target_doc td
    JOIN withdrawn_message_ids wmi ON true
    JOIN public.messages m
      ON m.id = wmi.message_id
     AND m.tenant_id = td.tenant_id
     AND ((m.attachments <> '[]'::jsonb AND m.attachments @> jsonb_build_array(jsonb_build_object('document_id', td.id)))
          OR m.segments @> jsonb_build_array(jsonb_build_object('document_id', td.id)))
    JOIN public.rooms mr
      ON mr.id = m.room_id
     AND mr.tenant_id = m.tenant_id
    JOIN public.document_context_bindings b
      ON b.tenant_id = td.tenant_id
     AND b.document_id = td.id
     AND b.binding_kind = 'room'
     AND b.status = 'active'
     AND b.room_id IN (m.room_id, COALESCE(mr.parent_room_id, mr.id))
    ORDER BY b.id, m.created_at ASC, m.id ASC
), withdrawn_upload_bindings AS MATERIALIZED (
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.rooms upload_room
      ON upload_room.tenant_id = wcb.tenant_id
     AND (upload_room.id = wcb.room_id OR upload_room.parent_room_id = wcb.room_id)
    JOIN public.room_events upload_evt
      ON upload_evt.tenant_id = wcb.tenant_id
     AND upload_evt.room_id = upload_room.id
     AND upload_evt.event_type = 'document.created'
     AND upload_evt.resource_id = wcb.document_id
), kept_withdrawn_bindings AS MATERIALIZED (
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.rooms sr
      ON sr.tenant_id = wcb.tenant_id
     AND (sr.id = wcb.room_id OR sr.parent_room_id = wcb.room_id)
    JOIN public.messages vm
      ON vm.tenant_id = wcb.tenant_id
     AND vm.room_id = sr.id
     AND vm.id <> wcb.message_id
     AND ((vm.attachments <> '[]'::jsonb AND vm.attachments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
          OR vm.segments @> jsonb_build_array(jsonb_build_object('document_id', wcb.document_id)))
    LEFT JOIN withdrawn_message_ids vm_w ON vm_w.message_id = vm.id
    WHERE vm_w.message_id IS NULL
    UNION
    SELECT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    WHERE wcb.role = 'viewer'
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.document_events de
      ON de.tenant_id = wcb.tenant_id
     AND de.document_id = wcb.document_id
     AND de.event_type = 'document.binding_updated'
     AND de.resource_kind = 'binding_context'
     AND de.resource_id LIKE ('room_standalone:' || wcb.room_id || '|%')
    LEFT JOIN public.document_events rev
      ON rev.tenant_id = de.tenant_id
     AND rev.document_id = de.document_id
     AND rev.sequence > de.sequence
     AND (rev.event_type = 'document.trashed'
          OR (rev.event_type = 'document.binding_updated'
              AND rev.resource_kind = 'binding_context'
              AND rev.resource_id LIKE ('room_removed:' || wcb.room_id || '|%')))
    WHERE rev.id IS NULL
    UNION
    SELECT DISTINCT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    JOIN public.document_events de
      ON de.tenant_id = wcb.tenant_id
     AND de.document_id = wcb.document_id
     AND de.event_type = 'document.created'
     AND de.occurred_at < wcb.message_created_at
    LEFT JOIN withdrawn_upload_bindings wub ON wub.binding_id = wcb.binding_id
    LEFT JOIN public.document_events msg_bind
      ON msg_bind.tenant_id = wcb.tenant_id
     AND msg_bind.document_id = wcb.document_id
     AND msg_bind.event_type = 'document.binding_updated'
     AND msg_bind.resource_kind = 'binding_context'
     AND msg_bind.resource_id LIKE ('room_message_attachment:' || wcb.room_id || '|%')
    LEFT JOIN public.document_events trashed_evt
      ON trashed_evt.tenant_id = wcb.tenant_id
     AND trashed_evt.document_id = wcb.document_id
     AND trashed_evt.event_type = 'document.trashed'
    WHERE (wcb.role = 'editor' OR wcb.owner_actor_kind = 'agent')
      AND wcb.access_epoch = 1
      AND wcb.binding_updated_at < wcb.message_created_at
      AND wub.binding_id IS NULL
      AND msg_bind.id IS NULL
      AND trashed_evt.id IS NULL
), suppressed_room_bindings AS MATERIALIZED (
    SELECT wcb.binding_id
    FROM withdrawn_candidate_bindings wcb
    LEFT JOIN kept_withdrawn_bindings kb ON kb.binding_id = wcb.binding_id
    WHERE kb.binding_id IS NULL
)
SELECT document.tenant_id,
       document.actor_id,
       document.actor_kind,
       document.actor_display_name,
       true,
       NOT target.read_only AND effective.role IN ('owner', 'manager', 'editor'),
       NOT target.read_only AND effective.role IN ('owner', 'manager'),
       true,
       CASE WHEN target.read_only THEN 'viewer' ELSE effective.role END,
       CASE WHEN document.owner_actor_id = document.actor_id THEN jsonb_build_array(jsonb_build_object(
         'schema_version', 2, 'source_id', 'owner:' || document.id,
         'source_version', 1, 'source_kind', 'owner', 'status', 'active', 'role', 'owner',
         'grantor_actor_id', document.owner_actor_id,
         'target', jsonb_build_object('kind', 'human', 'id', document.actor_id),
         'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
         'created_at', document.created_at, 'updated_at', document.updated_at))
       ELSE '[]'::jsonb END
FROM target_doc document
CROSS JOIN LATERAL (
    SELECT GREATEST(
        CASE WHEN document.owner_actor_id = document.actor_id THEN 4 ELSE 0 END,
        CASE WHEN document.owner_actor_kind = 'agent' AND EXISTS (
            SELECT 1 FROM public.agent_registrations reg
            WHERE reg.actor_id = document.owner_actor_id
              AND reg.tenant_id = document.tenant_id
              AND COALESCE(
                  reg.user_artifact_owner_actor_id,
                  reg.represented_human_actor_id,
                  reg.created_by_actor_id
              ) = document.actor_id
        ) THEN 4 ELSE 0 END,
        COALESCE((
            SELECT MAX(CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM public.document_direct_collaborators collab
            WHERE collab.document_id = document.id
              AND collab.tenant_id = document.tenant_id
              AND collab.target_actor_id = document.actor_id
              AND collab.status = 'active'
        ), 0),
        COALESCE((
            SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM public.document_context_bindings binding
            LEFT JOIN suppressed_room_bindings srb ON srb.binding_id = binding.id
            JOIN public.rooms room
              ON room.id = binding.room_id
             AND room.tenant_id = binding.tenant_id
             AND room.deleted_at IS NULL
             AND room.deletion_started_at IS NULL
             AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = document.actor_id)
            JOIN public.rooms access_room
              ON access_room.id = COALESCE(room.parent_room_id, room.id)
             AND access_room.tenant_id = binding.tenant_id
             AND access_room.parent_room_id IS NULL
             AND access_room.deleted_at IS NULL
             AND access_room.deletion_started_at IS NULL
             AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = document.actor_id)
            JOIN public.active_room_members member
              ON member.room_id = access_room.id
             AND member.tenant_id = binding.tenant_id
             AND member.actor_id = document.actor_id
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'room'
              AND srb.binding_id IS NULL
              AND public.room_actor_participating(access_room.id, document.actor_id)
        ), 0),
        COALESCE((
            SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM public.document_context_bindings binding
            JOIN public.work_items item
              ON item.id = binding.work_item_id
             AND item.tenant_id = binding.tenant_id
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'task'
              AND (
                  item.created_by_actor_id = document.actor_id
                  OR EXISTS (SELECT 1 FROM public.work_item_assignments assignment
                      WHERE assignment.work_item_id = item.id
                        AND assignment.tenant_id = item.tenant_id
                        AND assignment.actor_id = document.actor_id)
                  OR EXISTS (SELECT 1 FROM public.work_item_description_references reference
                      WHERE reference.work_item_id = item.id
                        AND reference.tenant_id = item.tenant_id
                        AND reference.actor_id = document.actor_id)
                  OR EXISTS (SELECT 1 FROM public.work_item_comment_references reference
                      WHERE reference.work_item_id = item.id
                        AND reference.tenant_id = item.tenant_id
                        AND reference.actor_id = document.actor_id)
                  OR EXISTS (SELECT 1 FROM public.work_item_access_grants grant_row
                      WHERE grant_row.work_item_id = item.id
                        AND grant_row.tenant_id = item.tenant_id
                        AND grant_row.actor_id = document.actor_id)
              )
        ), 0),
        COALESCE((
            SELECT MAX(CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END)
            FROM public.document_context_bindings binding
            JOIN public.personal_wikis wiki
              ON wiki.id = binding.wiki_id
             AND wiki.tenant_id = binding.tenant_id
             AND wiki.deleted_at IS NULL
             AND wiki.owner_actor_id = document.actor_id
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind IN ('wiki_source', 'wiki_page')
        ), 0)
    ) AS role_rank
) granted
CROSS JOIN LATERAL (
    SELECT CASE granted.role_rank
        WHEN 4 THEN 'owner'
        WHEN 3 THEN 'manager'
        WHEN 2 THEN 'editor'
        WHEN 1 THEN 'viewer'
    END AS role
) effective
CROSS JOIN LATERAL (
    SELECT EXISTS (
        SELECT 1 FROM public.document_context_bindings page
        WHERE page.document_id = document.id
          AND page.tenant_id = document.tenant_id
          AND page.binding_kind = 'wiki_page'
    ) AS read_only
) target
WHERE granted.role_rank > 0
  AND NOT EXISTS (
      SELECT 1
      FROM (
          SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
          FROM public.capture_sessions cap
          WHERE cap.transcript_document_id = document.id
            AND cap.tenant_id = document.tenant_id
          UNION
          SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
          FROM public.capture_sessions cap
          WHERE cap.document_id = document.id
            AND cap.tenant_id = document.tenant_id
          UNION
          SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
          FROM public.capture_sessions cap
          WHERE cap.source_audio_document_id = document.id
            AND cap.tenant_id = document.tenant_id
      ) cap
      WHERE NOT (
          cap.hidden_at IS NULL
          AND NOT EXISTS (
              SELECT 1
              FROM public.enterprise_memberships em
              WHERE em.tenant_id = document.tenant_id
                AND em.actor_id = document.actor_id
                AND em.status IN ('suspended', 'offboarded')
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.enterprise_memberships em
              WHERE em.tenant_id = document.tenant_id
                AND document.actor_account_id IS NOT NULL
                AND em.account_id = document.actor_account_id
                AND em.status IN ('suspended', 'offboarded')
          )
          AND EXISTS (
              SELECT 1
              FROM public.rooms cap_room
              JOIN public.rooms cap_access_room
                ON cap_access_room.id = COALESCE(cap_room.parent_room_id, cap_room.id)
               AND cap_access_room.tenant_id = cap_room.tenant_id
               AND cap_access_room.parent_room_id IS NULL
               AND cap_access_room.deleted_at IS NULL
               AND cap_access_room.deletion_started_at IS NULL
               AND (cap_access_room.side_chat_kind <> 'btw' OR cap_access_room.owner_human_actor_id = document.actor_id)
              WHERE cap_room.id = cap.room_id
                AND cap_room.tenant_id = cap.tenant_id
                AND cap_room.deleted_at IS NULL
                AND cap_room.deletion_started_at IS NULL
                AND (cap_room.side_chat_kind <> 'btw' OR cap_room.owner_human_actor_id = document.actor_id)
                AND (
                    (
                        cap.created_by_actor_id = document.actor_id
                        AND (
                            cap_access_room.direct_human_actor_id = document.actor_id
                            OR cap_access_room.channel_human_actor_id = document.actor_id
                            OR (
                                cap_access_room.side_chat_kind = 'btw'
                                AND cap_access_room.owner_human_actor_id = document.actor_id
                            )
                        )
                        AND NOT EXISTS (
                            SELECT 1
                            FROM public.room_member_states departed_personal
                            WHERE departed_personal.room_id = cap_access_room.id
                              AND departed_personal.actor_id = document.actor_id
                              AND departed_personal.left_at IS NOT NULL
                              AND NOT EXISTS (
                                  SELECT 1
                                  FROM public.room_members active_personal
                                  WHERE active_personal.tenant_id = cap.tenant_id
                                    AND active_personal.room_id = cap_access_room.id
                                    AND active_personal.actor_id = document.actor_id
                                    AND active_personal.membership_epoch_id <> departed_personal.participation_epoch_id
                              )
                        )
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_members membership
                        LEFT JOIN public.room_membership_event_floors parent_floor
                          ON parent_floor.membership_epoch_id = membership.membership_epoch_id
                         AND parent_floor.room_id = cap_access_room.id
                        LEFT JOIN public.room_membership_event_floors room_floor
                          ON room_floor.membership_epoch_id = membership.membership_epoch_id
                         AND room_floor.room_id = cap_room.id
                        WHERE membership.tenant_id = cap.tenant_id
                          AND membership.room_id = cap_access_room.id
                          AND membership.actor_id = document.actor_id
                          AND NOT EXISTS (
                              SELECT 1
                              FROM public.room_member_states departed
                              WHERE departed.room_id = membership.room_id
                                AND departed.actor_id = membership.actor_id
                                AND departed.participation_epoch_id = membership.membership_epoch_id
                                AND departed.left_at IS NOT NULL
                          )
                          AND (
                              (
                                  COALESCE(parent_floor.floor_room_seq, 0::bigint) = 0
                                  AND COALESCE(room_floor.floor_room_seq, 0::bigint) = 0
                              )
                              OR (
                                  NOT EXISTS (
                                      SELECT 1
                                      FROM public.room_member_states prior_departure
                                      WHERE prior_departure.room_id = membership.room_id
                                        AND prior_departure.actor_id = membership.actor_id
                                        AND prior_departure.left_at IS NOT NULL
                                        AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                                  )
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM public.room_events prior_removed
                                      WHERE prior_removed.room_id = membership.room_id
                                        AND prior_removed.tenant_id = membership.tenant_id
                                        AND prior_removed.event_type = 'room.member.removed'
                                        AND prior_removed.resource_id = membership.actor_id
                                        AND prior_removed.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                  )
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM public.room_events prior_left
                                      WHERE prior_left.room_id = membership.room_id
                                        AND prior_left.tenant_id = membership.tenant_id
                                        AND prior_left.event_type = 'room.participation.changed'
                                        AND prior_left.resource_id = membership.actor_id
                                        AND prior_left.payload ->> 'status' = 'left'
                                        AND prior_left.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                  )
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM public.room_events prior_added
                                      WHERE prior_added.room_id = membership.room_id
                                        AND prior_added.tenant_id = membership.tenant_id
                                        AND prior_added.event_type = 'room.member.added'
                                        AND prior_added.resource_id = membership.actor_id
                                      OFFSET 1
                                      LIMIT 1
                                  )
                              )
                              OR (
                                  CASE
                                      WHEN COALESCE(room_floor.floor_room_seq, 0::bigint) > 0 THEN
                                          COALESCE(
                                              (
                                                  SELECT cap_ev.room_seq > COALESCE(room_floor.floor_room_seq, 0::bigint)
                                                  FROM public.room_events cap_ev
                                                  WHERE cap_ev.room_id = cap.room_id
                                                    AND cap_ev.tenant_id = cap.tenant_id
                                                    AND cap_ev.event_type = 'capture.session.changed'
                                                    AND cap_ev.payload ->> 'status' = 'starting'
                                                    AND cap_ev.resource_id = cap.id
                                                  ORDER BY cap_ev.room_seq ASC
                                                  LIMIT 1
                                              ),
                                              cap.created_at >= membership.joined_at
                                          )
                                      ELSE
                                          cap.created_at >= membership.joined_at
                                  END
                              )
                          )
                    )
                )
          )
      )
  )
$$;
-- +goose StatementEnd

DROP VIEW IF EXISTS memory_source.subject_conversation_messages;

CREATE OR REPLACE VIEW memory_source.conversation_messages AS
 SELECT message.id,
    message.tenant_id,
    message.room_id,
    message.author_actor_id,
    author.display_name AS author_display_name,
    author.kind AS author_kind,
    message.message_kind,
    message.body,
    message.created_at
   FROM ((public.messages message
     JOIN public.actors author ON (((author.id = message.author_actor_id) AND (author.tenant_id = message.tenant_id))))
     JOIN public.rooms room ON (((room.id = message.room_id) AND (room.tenant_id = message.tenant_id))))
  WHERE ((message.message_kind = 'conversation'::text)
    AND (NOT room.memory_excluded)
    AND (NOT (EXISTS ( SELECT 1
           FROM public.rooms parent
          WHERE ((parent.id = room.parent_room_id) AND (parent.tenant_id = room.tenant_id) AND parent.memory_excluded)))));


CREATE OR REPLACE VIEW memory_source.subject_rooms AS
 SELECT subject.agent_management_id,
    subject.agent_actor_id,
    subject.represented_human_actor_id,
    room.tenant_id,
    room.id AS room_id,
    room.name AS room_name,
    room.created_by_actor_id AS room_created_by_actor_id,
    (EXISTS ( SELECT 1
           FROM public.active_room_members member
          WHERE ((member.tenant_id = room.tenant_id) AND (member.room_id = room.id) AND (member.actor_id = subject.agent_actor_id)))) AS agent_is_member,
    (EXISTS ( SELECT 1
           FROM public.active_room_members member
          WHERE ((member.tenant_id = room.tenant_id) AND (member.room_id = room.id) AND (member.actor_id = subject.represented_human_actor_id)))) AS represented_human_is_member
   FROM (memory_source.another_me_subjects subject
     JOIN public.rooms room ON (((room.tenant_id = subject.tenant_id) AND (room.deleted_at IS NULL) AND (NOT room.memory_excluded))))
  WHERE ((NOT (EXISTS ( SELECT 1
           FROM public.rooms parent
          WHERE ((parent.id = room.parent_room_id) AND (parent.tenant_id = room.tenant_id) AND parent.memory_excluded))))
    AND (EXISTS ( SELECT 1
           FROM public.active_room_members member
          WHERE ((member.tenant_id = room.tenant_id) AND (member.room_id = room.id) AND (member.actor_id = ANY (ARRAY[subject.agent_actor_id, subject.represented_human_actor_id]))))));

CREATE OR REPLACE VIEW memory_source.subject_recordings AS
 SELECT subject.agent_management_id,
    capture.id AS capture_id,
    capture.tenant_id,
    capture.room_id,
    room.name AS room_name,
    version.document_id,
    version.id AS version_id,
    version.sha256,
    version.size_bytes,
    capture.created_at AS started_at,
    GREATEST(capture.updated_at, version.created_at) AS ready_at,
    document.created_at AS source_date_at,
    (capture.transcript_end_offset_ms - capture.transcript_start_offset_ms) AS duration_ms,
    creator.id AS creator_id,
    creator.display_name AS creator_name,
    (EXISTS ( SELECT 1
           FROM public.room_members agent_member
          WHERE agent_member.tenant_id = capture.tenant_id
            AND agent_member.room_id = access_room.id
            AND agent_member.actor_id = subject.agent_actor_id
            AND NOT EXISTS (
                SELECT 1
                FROM public.room_member_states agent_departed
                WHERE agent_departed.room_id = agent_member.room_id
                  AND agent_departed.actor_id = agent_member.actor_id
                  AND agent_departed.participation_epoch_id = agent_member.membership_epoch_id
                  AND agent_departed.left_at IS NOT NULL
            ))) AS agent_is_member,
    true AS human_is_member,
    capture.requested_transcript_start_offset_ms AS recording_start_offset_ms,
        CASE
            WHEN capture.created_by_actor_id = subject.represented_human_actor_id THEN (
                SELECT json_agg(
                    json_build_object(
                        'kind', question.kind,
                        'task_sent', question.sent_message_id IS NOT NULL,
                        'question', question.question,
                        'answer', question.answer,
                        'answered', question.answered,
                        'cutoff_offset_ms', question.cutoff_offset_ms
                    )
                    ORDER BY question.created_at, question.id
                ) AS json_agg
                FROM public.voice_capture_questions question
                WHERE question.capture_session_id = capture.id
            )
            ELSE NULL::json
        END AS private_questions,
        CASE
            WHEN capture.created_by_actor_id = subject.represented_human_actor_id THEN (
                SELECT max(question.created_at) AS max
                FROM public.voice_capture_questions question
                WHERE question.capture_session_id = capture.id
            )
            ELSE NULL::timestamp with time zone
        END AS private_changed_at,
        CASE
            WHEN capture.quick_notes_state = 'ready'::text THEN NULLIF(btrim(capture.quick_notes ->> 'title'::text), ''::text)
            ELSE NULL::text
        END AS title
   FROM memory_source.another_me_subjects subject
     JOIN public.capture_sessions capture
       ON capture.tenant_id = subject.tenant_id
      AND capture.status = 'finalized'::text
      AND capture.hidden_at IS NULL
      AND capture.transcript_start_offset_ms IS NOT NULL
      AND capture.transcript_end_offset_ms IS NOT NULL
     JOIN public.rooms room
       ON room.id = capture.room_id
      AND room.tenant_id = capture.tenant_id
      AND room.deleted_at IS NULL
      AND room.deletion_started_at IS NULL
      AND (NOT room.memory_excluded)
      AND (room.side_chat_kind <> 'btw'::text OR room.owner_human_actor_id = subject.represented_human_actor_id)
     JOIN public.rooms access_room
       ON access_room.id = COALESCE(room.parent_room_id, room.id)
      AND access_room.tenant_id = room.tenant_id
      AND access_room.parent_room_id IS NULL
      AND access_room.deleted_at IS NULL
      AND access_room.deletion_started_at IS NULL
      AND (NOT access_room.memory_excluded)
      AND (access_room.side_chat_kind <> 'btw'::text OR access_room.owner_human_actor_id = subject.represented_human_actor_id)
     JOIN public.actors creator
       ON creator.id = capture.created_by_actor_id
      AND creator.tenant_id = capture.tenant_id
     JOIN public.document_versions version
       ON version.id = capture.transcript_document_version_id
      AND version.document_id = capture.transcript_document_id
      AND version.tenant_id = capture.tenant_id
      AND version.representation_format = ANY (ARRAY['markdown'::text, 'plain_text'::text])
     JOIN public.documents document
       ON document.id = version.document_id
      AND document.tenant_id = version.tenant_id
      AND document.status = 'active'::text
  WHERE NOT EXISTS (
        SELECT 1
        FROM public.enterprise_memberships em
        WHERE em.tenant_id = subject.tenant_id
          AND em.actor_id = subject.represented_human_actor_id
          AND em.status IN ('suspended'::text, 'offboarded'::text)
    )
    AND NOT EXISTS (
        SELECT 1
        FROM public.enterprise_memberships em
        WHERE em.tenant_id = subject.tenant_id
          AND subject.represented_human_account_id IS NOT NULL
          AND em.account_id = subject.represented_human_account_id
          AND em.status IN ('suspended'::text, 'offboarded'::text)
    )
    AND (
        (
            capture.created_by_actor_id = subject.represented_human_actor_id
            AND (
                access_room.direct_human_actor_id = subject.represented_human_actor_id
                OR access_room.channel_human_actor_id = subject.represented_human_actor_id
                OR (
                    access_room.side_chat_kind = 'btw'::text
                    AND access_room.owner_human_actor_id = subject.represented_human_actor_id
                )
            )
            AND NOT EXISTS (
                SELECT 1
                FROM public.room_member_states departed_personal
                WHERE departed_personal.room_id = access_room.id
                  AND departed_personal.actor_id = subject.represented_human_actor_id
                  AND departed_personal.left_at IS NOT NULL
                  AND NOT EXISTS (
                      SELECT 1
                      FROM public.room_members active_personal
                      WHERE active_personal.tenant_id = capture.tenant_id
                        AND active_personal.room_id = access_room.id
                        AND active_personal.actor_id = subject.represented_human_actor_id
                        AND active_personal.membership_epoch_id <> departed_personal.participation_epoch_id
                  )
            )
        )
        OR EXISTS (
            SELECT 1
            FROM public.room_members membership
            LEFT JOIN public.room_membership_event_floors parent_floor
              ON parent_floor.membership_epoch_id = membership.membership_epoch_id
             AND parent_floor.room_id = access_room.id
            LEFT JOIN public.room_membership_event_floors room_floor
              ON room_floor.membership_epoch_id = membership.membership_epoch_id
             AND room_floor.room_id = room.id
            WHERE membership.tenant_id = capture.tenant_id
              AND membership.room_id = access_room.id
              AND membership.actor_id = subject.represented_human_actor_id
              AND NOT EXISTS (
                  SELECT 1
                  FROM public.room_member_states departed
                  WHERE departed.room_id = membership.room_id
                    AND departed.actor_id = membership.actor_id
                    AND departed.participation_epoch_id = membership.membership_epoch_id
                    AND departed.left_at IS NOT NULL
              )
              AND (
                  (
                      COALESCE(parent_floor.floor_room_seq, 0::bigint) = 0
                      AND COALESCE(room_floor.floor_room_seq, 0::bigint) = 0
                  )
                  OR (
                      NOT EXISTS (
                          SELECT 1
                          FROM public.room_member_states prior_departure
                          WHERE prior_departure.room_id = membership.room_id
                            AND prior_departure.actor_id = membership.actor_id
                            AND prior_departure.left_at IS NOT NULL
                            AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                      )
                      AND NOT EXISTS (
                          SELECT 1
                          FROM public.room_events prior_removed
                          WHERE prior_removed.room_id = membership.room_id
                            AND prior_removed.tenant_id = membership.tenant_id
                            AND prior_removed.event_type = 'room.member.removed'::text
                            AND prior_removed.resource_id = membership.actor_id
                            AND prior_removed.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                      )
                      AND NOT EXISTS (
                          SELECT 1
                          FROM public.room_events prior_left
                          WHERE prior_left.room_id = membership.room_id
                            AND prior_left.tenant_id = membership.tenant_id
                            AND prior_left.event_type = 'room.participation.changed'::text
                            AND prior_left.resource_id = membership.actor_id
                            AND prior_left.payload ->> 'status'::text = 'left'::text
                            AND prior_left.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                      )
                      AND NOT EXISTS (
                          SELECT 1
                          FROM public.room_events prior_added
                          WHERE prior_added.room_id = membership.room_id
                            AND prior_added.tenant_id = membership.tenant_id
                            AND prior_added.event_type = 'room.member.added'::text
                            AND prior_added.resource_id = membership.actor_id
                          OFFSET 1
                          LIMIT 1
                      )
                  )
                  OR (
                      CASE
                          WHEN COALESCE(room_floor.floor_room_seq, 0::bigint) > 0 THEN
                              COALESCE(
                                  (
                                      SELECT cap_ev.room_seq > COALESCE(room_floor.floor_room_seq, 0::bigint)
                                      FROM public.room_events cap_ev
                                      WHERE cap_ev.room_id = capture.room_id
                                        AND cap_ev.tenant_id = capture.tenant_id
                                        AND cap_ev.event_type = 'capture.session.changed'::text
                                        AND cap_ev.payload ->> 'status'::text = 'starting'::text
                                        AND cap_ev.resource_id = capture.id
                                      ORDER BY cap_ev.room_seq ASC
                                      LIMIT 1
                                  ),
                                  capture.created_at >= membership.joined_at
                              )
                          ELSE
                              capture.created_at >= membership.joined_at
                      END
                  )
              )
        )
    );

CREATE OR REPLACE VIEW memory_source.another_me_subjects AS
 SELECT registration.tenant_id,
    registration.actor_id AS agent_actor_id,
    registration.agent_management_id,
    agent_actor.display_name AS agent_display_name,
    registration.represented_human_actor_id,
    human_actor.display_name AS represented_human_display_name,
    human_actor.account_id AS represented_human_account_id,
    profile_current.revision_id AS user_profile_revision_id,
    profile_revision.markdown AS user_profile_markdown,
    ((human_actor.account_id IS NOT NULL))::boolean AS human_is_tenant_member
   FROM ((((public.agent_registrations registration
     JOIN public.actors agent_actor ON (((agent_actor.id = registration.actor_id) AND (agent_actor.tenant_id = registration.tenant_id))))
     JOIN public.actors human_actor ON (((human_actor.id = registration.represented_human_actor_id) AND (human_actor.tenant_id = registration.tenant_id) AND (human_actor.kind = 'human'::text))))
     LEFT JOIN public.personal_profile_currents profile_current ON (((profile_current.tenant_id = registration.tenant_id) AND (profile_current.owner_actor_id = registration.represented_human_actor_id))))
     LEFT JOIN public.personal_profile_revisions profile_revision ON ((profile_revision.id = profile_current.revision_id)))
  WHERE ((registration.agent_type = 'anotherme'::text) AND (registration.status = 'active'::text));


DROP INDEX IF EXISTS public.idx_messages_room_conversation_seq;
DROP INDEX IF EXISTS public.idx_room_events_membership_rejoin_lookup;
DROP INDEX IF EXISTS public.idx_enterprise_memberships_tenant_account_inactive;
DROP INDEX IF EXISTS public.idx_enterprise_memberships_tenant_actor_inactive;

ALTER TABLE public.room_membership_event_floors
    DROP COLUMN IF EXISTS updated_at;
