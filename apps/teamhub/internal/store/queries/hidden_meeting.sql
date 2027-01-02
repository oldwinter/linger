-- name: HideMeeting :one
-- Hides a Capture's meeting from the calling Human's own Meetings view only,
-- after verifying the capture is not globally hidden and belongs to an active
-- root Room or depth-1 Thread where an active Human caller owns the personal
-- Room as creator or holds active non-departed membership above any rejoin
-- floor. Found is false when the Capture does not exist in the Space or the
-- caller has no access to it. Hiding it again keeps the first hide timestamp.
WITH authorized AS (
    SELECT capture.id, capture.tenant_id
    FROM public.capture_sessions capture
    JOIN public.rooms room
      ON room.id = capture.room_id
     AND room.tenant_id = capture.tenant_id
     AND room.deleted_at IS NULL
     AND room.deletion_started_at IS NULL
    JOIN public.rooms access_room
      ON access_room.id = COALESCE(room.parent_room_id, room.id)
     AND access_room.tenant_id = room.tenant_id
     AND access_room.parent_room_id IS NULL
     AND access_room.deleted_at IS NULL
     AND access_room.deletion_started_at IS NULL
    WHERE capture.id = sqlc.arg(capture_session_id)::text
      AND capture.tenant_id = sqlc.arg(tenant_id)::text
      AND capture.hidden_at IS NULL
      AND EXISTS (
          SELECT 1
          FROM public.actors owner_actor
          WHERE owner_actor.id = sqlc.arg(owner_actor_id)::text
            AND owner_actor.tenant_id = capture.tenant_id
            AND owner_actor.kind = 'human'
            AND NOT EXISTS (
                SELECT 1
                FROM public.enterprise_memberships em
                WHERE em.tenant_id = owner_actor.tenant_id
                  AND em.account_id = owner_actor.account_id
                  AND em.status IN ('suspended', 'offboarded')
            )
      )
      AND (
          (
              capture.created_by_actor_id = sqlc.arg(owner_actor_id)::text
              AND (
                  access_room.direct_human_actor_id = sqlc.arg(owner_actor_id)::text
                  OR access_room.channel_human_actor_id = sqlc.arg(owner_actor_id)::text
                  OR (
                      access_room.side_chat_kind = 'btw'
                      AND access_room.owner_human_actor_id = sqlc.arg(owner_actor_id)::text
                  )
              )
              AND NOT EXISTS (
                  SELECT 1
                  FROM public.room_member_states departed_personal
                  WHERE departed_personal.room_id = access_room.id
                    AND departed_personal.actor_id = sqlc.arg(owner_actor_id)::text
                    AND departed_personal.left_at IS NOT NULL
                    AND NOT EXISTS (
                        SELECT 1
                        FROM public.room_members active_personal
                        WHERE active_personal.tenant_id = capture.tenant_id
                          AND active_personal.room_id = access_room.id
                          AND active_personal.actor_id = sqlc.arg(owner_actor_id)::text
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
                AND membership.actor_id = sqlc.arg(owner_actor_id)::text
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
                        coalesce(parent_floor.floor_room_seq, 0) = 0
                        AND coalesce(room_floor.floor_room_seq, 0) = 0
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
                              AND prior_removed.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
                        )
                        AND NOT EXISTS (
                            SELECT 1
                            FROM public.room_events prior_left
                            WHERE prior_left.room_id = membership.room_id
                              AND prior_left.tenant_id = membership.tenant_id
                              AND prior_left.event_type = 'room.participation.changed'
                              AND prior_left.resource_id = membership.actor_id
                              AND prior_left.payload ->> 'status' = 'left'
                              AND prior_left.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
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
                            WHEN coalesce(room_floor.floor_room_seq, 0) > 0 THEN
                                COALESCE(
                                    (
                                        SELECT cap_ev.room_seq > coalesce(room_floor.floor_room_seq, 0)
                                        FROM public.room_events cap_ev
                                        WHERE cap_ev.room_id = capture.room_id
                                          AND cap_ev.tenant_id = capture.tenant_id
                                          AND cap_ev.event_type = 'capture.session.changed'
                                          AND cap_ev.payload ->> 'status' = 'starting'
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
                                                  AND rejoin_ev.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
                                                  AND rejoin_ev.event_type = ANY (ARRAY['room.member.removed'::text, 'room.participation.changed'::text, 'room.member.added'::text])
                                                  AND (
                                                      rejoin_ev.event_type <> 'room.participation.changed'::text
                                                      OR rejoin_ev.payload ->> 'status' IN ('left', 'joined')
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
                                              AND rejoin_ev.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
                                              AND rejoin_ev.event_type = ANY (ARRAY['room.member.removed'::text, 'room.participation.changed'::text, 'room.member.added'::text])
                                              AND (
                                                  rejoin_ev.event_type <> 'room.participation.changed'::text
                                                  OR rejoin_ev.payload ->> 'status' IN ('left', 'joined')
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
),
recorded AS (
    INSERT INTO public.hidden_meetings (tenant_id, owner_actor_id, capture_session_id)
    SELECT authorized.tenant_id, sqlc.arg(owner_actor_id)::text, authorized.id
    FROM authorized
    ON CONFLICT (tenant_id, owner_actor_id, capture_session_id) DO NOTHING
    RETURNING capture_session_id
)
SELECT EXISTS(SELECT 1 FROM authorized)::boolean AS found;
