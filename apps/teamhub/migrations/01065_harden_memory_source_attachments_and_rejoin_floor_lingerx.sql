-- +goose Up
-- Security 4xP1 follow-up:
-- 1. Exclude withdrawn queued messages from memory_source.subject_rooms,
--    memory_source.subject_conversation_messages,
--    memory_source.conversation_messages, and memory_source.message_attachments.
-- 2. Harden memory_source.message_attachments to require active documents
--    (status = 'active'), active non-excluded root/thread rooms, and non-withdrawn
--    conversation messages, and add per-subject
--    memory_source.subject_message_attachments enforcing
--    memory_source.human_can_read_document(represented_human_actor_id, ...).
-- 3. Idempotently backfill historical pre-01062 voluntary rejoin timestamps on
--    public.room_members.joined_at and public.room_membership_event_floors.updated_at.

-- 1. Harden memory_source.subject_rooms: exclude withdrawn queued messages
-- from the post-floor activity check so a rejoined subject does not see a room
-- activated solely by a canceled queued message.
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
              AND NOT EXISTS (
                  SELECT 1
                  FROM public.agent_runtime_inputs withdrawn
                  WHERE withdrawn.source_kind = 'inbox'::text
                    AND withdrawn.source_message_id IS NOT NULL
                    AND withdrawn.source_message_id = msg.id
                    AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
                    AND NOT EXISTS (
                        SELECT 1
                        FROM public.agent_runtime_inputs remaining
                        WHERE remaining.source_kind = 'inbox'::text
                          AND remaining.source_message_id = withdrawn.source_message_id
                          AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
                    )
              )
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
                                                  AND rejoin_ev.event_type = ANY (ARRAY['room.member.removed'::text, 'room.participation.changed'::text, 'room.member.added'::text])
                                                  AND (
                                                      rejoin_ev.event_type <> 'room.participation.changed'::text
                                                      OR rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text)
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
                                              AND rejoin_ev.event_type = ANY (ARRAY['room.member.removed'::text, 'room.participation.changed'::text, 'room.member.added'::text])
                                              AND (
                                                  rejoin_ev.event_type <> 'room.participation.changed'::text
                                                  OR rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text)
                                              )
                                        ),
                                        membership.joined_at
                                    )
                                )
                  END
              )
        )
    );

-- 2. Harden memory_source.subject_conversation_messages: exclude withdrawn
-- queued messages using the canonical canceled-inbox NOT EXISTS filter.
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
    AND NOT EXISTS (
        SELECT 1
        FROM public.agent_runtime_inputs withdrawn
        WHERE withdrawn.source_kind = 'inbox'::text
          AND withdrawn.source_message_id IS NOT NULL
          AND withdrawn.source_message_id = message.id
          AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
          AND NOT EXISTS (
              SELECT 1
              FROM public.agent_runtime_inputs remaining
              WHERE remaining.source_kind = 'inbox'::text
                AND remaining.source_message_id = withdrawn.source_message_id
                AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
          )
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
                                      AND rejoin_ev.event_type = ANY (ARRAY['room.member.removed'::text, 'room.participation.changed'::text, 'room.member.added'::text])
                                      AND (
                                          rejoin_ev.event_type <> 'room.participation.changed'::text
                                          OR rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text)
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
                                  AND rejoin_ev.event_type = ANY (ARRAY['room.member.removed'::text, 'room.participation.changed'::text, 'room.member.added'::text])
                                  AND (
                                      rejoin_ev.event_type <> 'room.participation.changed'::text
                                      OR rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text)
                                  )
                            ),
                            membership.joined_at
                        )
                    )
            END
        )
    );

-- 3. Harden memory_source.conversation_messages (preserving exact 9 columns):
-- exclude withdrawn queued messages using the canonical canceled-inbox filter.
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
    AND NOT EXISTS (
        SELECT 1
        FROM public.agent_runtime_inputs withdrawn
        WHERE withdrawn.source_kind = 'inbox'::text
          AND withdrawn.source_message_id IS NOT NULL
          AND withdrawn.source_message_id = message.id
          AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
          AND NOT EXISTS (
              SELECT 1
              FROM public.agent_runtime_inputs remaining
              WHERE remaining.source_kind = 'inbox'::text
                AND remaining.source_message_id = withdrawn.source_message_id
                AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
          )
    )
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
                                              AND rejoin_ev.event_type = ANY (ARRAY['room.member.removed'::text, 'room.participation.changed'::text, 'room.member.added'::text])
                                              AND (
                                                  rejoin_ev.event_type <> 'room.participation.changed'::text
                                                  OR rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text)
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
                                          AND rejoin_ev.event_type = ANY (ARRAY['room.member.removed'::text, 'room.participation.changed'::text, 'room.member.added'::text])
                                          AND (
                                              rejoin_ev.event_type <> 'room.participation.changed'::text
                                              OR rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text)
                                          )
                                    ),
                                    membership.joined_at
                                )
                            )
                  END
              )
          )
    );

-- 4. Harden memory_source.message_attachments (preserving exact 11 columns):
-- require active documents (status = 'active'), active non-excluded rooms
-- (depth <= 1), conversation messages, and exclude withdrawn queued messages.
CREATE OR REPLACE VIEW memory_source.message_attachments AS
 SELECT message.id AS message_id,
    ((item.ordinality - 1))::integer AS "position",
    message.tenant_id,
    ((item.value ->> 'document_id'::text))::text AS document_id,
    ((item.value ->> 'document_version_id'::text))::text AS document_version_id,
    version.filename,
    version.representation_format,
    version.media_type,
    version.size_bytes,
    version.sha256,
    (EXISTS ( SELECT 1
           FROM public.capture_sessions capture
          WHERE ((capture.tenant_id = message.tenant_id) AND (capture.transcript_document_id = (item.value ->> 'document_id'::text))))) AS is_recording_transcript
   FROM public.messages message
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
     CROSS JOIN LATERAL jsonb_array_elements(message.attachments) WITH ORDINALITY item(value, ordinality)
     JOIN public.document_versions version
       ON version.id = (item.value ->> 'document_version_id'::text)
      AND version.tenant_id = message.tenant_id
      AND version.document_id = (item.value ->> 'document_id'::text)
     JOIN public.documents document
       ON document.id = version.document_id
      AND document.tenant_id = version.tenant_id
      AND document.status = 'active'::text
  WHERE message.message_kind = 'conversation'::text
    AND NOT EXISTS (
        SELECT 1
        FROM public.agent_runtime_inputs withdrawn
        WHERE withdrawn.source_kind = 'inbox'::text
          AND withdrawn.source_message_id IS NOT NULL
          AND withdrawn.source_message_id = message.id
          AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
          AND NOT EXISTS (
              SELECT 1
              FROM public.agent_runtime_inputs remaining
              WHERE remaining.source_kind = 'inbox'::text
                AND remaining.source_message_id = withdrawn.source_message_id
                AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE
          )
    );

-- 5. Add per-subject memory_source.subject_message_attachments so attachment
-- collection enforces subject-scoped message visibility AND document read
-- authorization (memory_source.human_can_read_document) at the SQL layer.
CREATE OR REPLACE VIEW memory_source.subject_message_attachments AS
 SELECT subject.agent_management_id,
    subject.agent_actor_id,
    subject.represented_human_actor_id,
    attachment.message_id,
    attachment."position",
    attachment.tenant_id,
    attachment.document_id,
    attachment.document_version_id,
    attachment.filename,
    attachment.representation_format,
    attachment.media_type,
    attachment.size_bytes,
    attachment.sha256,
    attachment.is_recording_transcript
   FROM memory_source.subject_conversation_messages subject
     JOIN memory_source.message_attachments attachment
       ON attachment.message_id = subject.id
      AND attachment.tenant_id = subject.tenant_id
  WHERE memory_source.human_can_read_document(
      subject.represented_human_actor_id,
      attachment.tenant_id,
      attachment.document_id
  );

-- 6. Idempotent one-time historical backfill for pre-01062 voluntary rejoins:
-- advance stale room_members.joined_at and stamp room_membership_event_floors.updated_at
-- to the latest rejoin/membership event timestamp at or below the parent floor.
WITH historical_rejoins AS (
    SELECT rm.membership_epoch_id,
           rm.room_id,
           rm.tenant_id,
           rm.actor_id,
           MAX(rejoin_ev.occurred_at) AS rejoin_occurred_at
    FROM public.room_members rm
    JOIN public.room_membership_event_floors pf
      ON pf.membership_epoch_id = rm.membership_epoch_id
     AND pf.room_id = rm.room_id
     AND pf.floor_room_seq > 0
    JOIN public.room_events rejoin_ev
      ON rejoin_ev.tenant_id = rm.tenant_id
     AND rejoin_ev.room_id = rm.room_id
     AND rejoin_ev.resource_id = rm.actor_id
     AND rejoin_ev.room_seq <= pf.floor_room_seq
     AND rejoin_ev.event_type = ANY (ARRAY['room.member.removed'::text, 'room.participation.changed'::text, 'room.member.added'::text])
     AND (
         rejoin_ev.event_type <> 'room.participation.changed'::text
         OR rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text)
     )
    WHERE EXISTS (
        SELECT 1
        FROM public.room_member_states prior_departure
        WHERE prior_departure.room_id = rm.room_id
          AND prior_departure.actor_id = rm.actor_id
          AND prior_departure.left_at IS NOT NULL
          AND prior_departure.participation_epoch_id IS DISTINCT FROM rm.membership_epoch_id
    )
       OR EXISTS (
        SELECT 1
        FROM public.room_events prior_removed
        WHERE prior_removed.room_id = rm.room_id
          AND prior_removed.tenant_id = rm.tenant_id
          AND prior_removed.event_type = 'room.member.removed'::text
          AND prior_removed.resource_id = rm.actor_id
          AND prior_removed.room_seq <= pf.floor_room_seq
    )
       OR EXISTS (
        SELECT 1
        FROM public.room_events prior_left
        WHERE prior_left.room_id = rm.room_id
          AND prior_left.tenant_id = rm.tenant_id
          AND prior_left.event_type = 'room.participation.changed'::text
          AND prior_left.resource_id = rm.actor_id
          AND prior_left.payload ->> 'status'::text = 'left'::text
          AND prior_left.room_seq <= pf.floor_room_seq
    )
       OR EXISTS (
        SELECT 1
        FROM public.room_events prior_added
        WHERE prior_added.room_id = rm.room_id
          AND prior_added.tenant_id = rm.tenant_id
          AND prior_added.event_type = 'room.member.added'::text
          AND prior_added.resource_id = rm.actor_id
        OFFSET 1
        LIMIT 1
    )
    GROUP BY rm.membership_epoch_id, rm.room_id, rm.tenant_id, rm.actor_id
)
UPDATE public.room_members rm
SET joined_at = GREATEST(rm.joined_at, hr.rejoin_occurred_at),
    updated_at = GREATEST(rm.updated_at, hr.rejoin_occurred_at)
FROM historical_rejoins hr
WHERE rm.membership_epoch_id = hr.membership_epoch_id
  AND rm.room_id = hr.room_id
  AND rm.actor_id = hr.actor_id
  AND rm.joined_at < hr.rejoin_occurred_at;

WITH historical_rejoins AS (
    SELECT rm.membership_epoch_id,
           rm.room_id,
           rm.tenant_id,
           rm.actor_id,
           MAX(rejoin_ev.occurred_at) AS rejoin_occurred_at
    FROM public.room_members rm
    JOIN public.room_membership_event_floors pf
      ON pf.membership_epoch_id = rm.membership_epoch_id
     AND pf.room_id = rm.room_id
     AND pf.floor_room_seq > 0
    JOIN public.room_events rejoin_ev
      ON rejoin_ev.tenant_id = rm.tenant_id
     AND rejoin_ev.room_id = rm.room_id
     AND rejoin_ev.resource_id = rm.actor_id
     AND rejoin_ev.room_seq <= pf.floor_room_seq
     AND rejoin_ev.event_type = ANY (ARRAY['room.member.removed'::text, 'room.participation.changed'::text, 'room.member.added'::text])
     AND (
         rejoin_ev.event_type <> 'room.participation.changed'::text
         OR rejoin_ev.payload ->> 'status'::text IN ('left'::text, 'joined'::text)
     )
    WHERE EXISTS (
        SELECT 1
        FROM public.room_member_states prior_departure
        WHERE prior_departure.room_id = rm.room_id
          AND prior_departure.actor_id = rm.actor_id
          AND prior_departure.left_at IS NOT NULL
          AND prior_departure.participation_epoch_id IS DISTINCT FROM rm.membership_epoch_id
    )
       OR EXISTS (
        SELECT 1
        FROM public.room_events prior_removed
        WHERE prior_removed.room_id = rm.room_id
          AND prior_removed.tenant_id = rm.tenant_id
          AND prior_removed.event_type = 'room.member.removed'::text
          AND prior_removed.resource_id = rm.actor_id
          AND prior_removed.room_seq <= pf.floor_room_seq
    )
       OR EXISTS (
        SELECT 1
        FROM public.room_events prior_left
        WHERE prior_left.room_id = rm.room_id
          AND prior_left.tenant_id = rm.tenant_id
          AND prior_left.event_type = 'room.participation.changed'::text
          AND prior_left.resource_id = rm.actor_id
          AND prior_left.payload ->> 'status'::text = 'left'::text
          AND prior_left.room_seq <= pf.floor_room_seq
    )
       OR EXISTS (
        SELECT 1
        FROM public.room_events prior_added
        WHERE prior_added.room_id = rm.room_id
          AND prior_added.tenant_id = rm.tenant_id
          AND prior_added.event_type = 'room.member.added'::text
          AND prior_added.resource_id = rm.actor_id
        OFFSET 1
        LIMIT 1
    )
    GROUP BY rm.membership_epoch_id, rm.room_id, rm.tenant_id, rm.actor_id
)
UPDATE public.room_membership_event_floors f
SET updated_at = GREATEST(COALESCE(f.updated_at, '-infinity'::timestamptz), hr.rejoin_occurred_at)
FROM historical_rejoins hr
WHERE f.membership_epoch_id = hr.membership_epoch_id
  AND (f.updated_at IS NULL OR f.updated_at < hr.rejoin_occurred_at);

-- +goose Down
-- Restore exact 01064 definitions of every modified memory_source view and drop
-- memory_source.subject_message_attachments. Historical monotonic timestamp
-- healing in room_members / room_membership_event_floors is intentionally kept
-- intact on rollback to avoid corrupting live membership state.

DROP VIEW IF EXISTS memory_source.subject_message_attachments;

CREATE OR REPLACE VIEW memory_source.message_attachments AS
 SELECT message.id AS message_id,
    ((item.ordinality - 1))::integer AS "position",
    message.tenant_id,
    ((item.value ->> 'document_id'::text))::text AS document_id,
    ((item.value ->> 'document_version_id'::text))::text AS document_version_id,
    version.filename,
    version.representation_format,
    version.media_type,
    version.size_bytes,
    version.sha256,
    (EXISTS ( SELECT 1
           FROM public.capture_sessions capture
          WHERE ((capture.tenant_id = message.tenant_id) AND (capture.transcript_document_id = (item.value ->> 'document_id'::text))))) AS is_recording_transcript
   FROM ((public.messages message
     CROSS JOIN LATERAL jsonb_array_elements(message.attachments) WITH ORDINALITY item(value, ordinality))
     JOIN public.document_versions version ON (((version.id = (item.value ->> 'document_version_id'::text)) AND (version.tenant_id = message.tenant_id) AND (version.document_id = (item.value ->> 'document_id'::text)))));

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
