-- name: HideMeeting :one
-- Hides a Capture's meeting from the calling Human's own Meetings view only,
-- after verifying the caller owns the capture or actively belongs to its Room.
-- Found is false when the Capture does not exist in the Space or the caller
-- has no access to it. Hiding it again keeps the first hide timestamp.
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
     AND access_room.deleted_at IS NULL
     AND access_room.deletion_started_at IS NULL
    WHERE capture.id = sqlc.arg(capture_session_id)::text
      AND capture.tenant_id = sqlc.arg(tenant_id)::text
      AND (
          capture.created_by_actor_id = sqlc.arg(owner_actor_id)::text
          OR EXISTS (
              SELECT 1
              FROM public.room_members membership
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
