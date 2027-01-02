-- name: GetRoomParticipationForAccount :one
SELECT NOT room_actor_participating(room.id,caller.id)::boolean AS has_left
FROM rooms room
JOIN actors caller ON caller.tenant_id=room.tenant_id AND caller.account_id=$2 AND caller.kind='human'
JOIN active_room_members membership ON membership.room_id=collaboration_membership_room_id(room.id) AND membership.actor_id=caller.id
WHERE room.id=$1;

-- name: ListParticipatingRoomsForAccount :many
SELECT room.id
FROM rooms room
JOIN actors caller ON caller.tenant_id=room.tenant_id AND caller.account_id=sqlc.arg(account_id) AND caller.kind='human'
JOIN active_room_members membership ON membership.room_id=collaboration_membership_room_id(room.id) AND membership.actor_id=caller.id
WHERE room.id=ANY(sqlc.arg(room_ids)::text[])
  AND room_actor_participating(room.id,caller.id) IS TRUE;

-- name: SetRoomParticipation :exec
INSERT INTO room_member_states(room_id,actor_id,read_through_room_seq,left_at,left_room_seq,participation_epoch_id)
VALUES(sqlc.arg(room_id),sqlc.arg(actor_id),sqlc.arg(room_seq),CASE WHEN sqlc.arg(has_left)::boolean THEN clock_timestamp() ELSE NULL END,sqlc.arg(room_seq),(SELECT membership_epoch_id FROM room_members WHERE room_id=sqlc.arg(room_id) AND actor_id=sqlc.arg(actor_id)))
ON CONFLICT (room_id,actor_id) DO UPDATE
SET participation_epoch_id=excluded.participation_epoch_id,left_at=excluded.left_at,left_room_seq=excluded.left_room_seq,
    read_through_room_seq=greatest(room_member_states.read_through_room_seq,excluded.read_through_room_seq),updated_at=now();

-- name: SetThreadParticipationReadStates :exec
INSERT INTO room_member_states(room_id,actor_id,read_through_room_seq,left_at,left_room_seq,participation_epoch_id)
SELECT child.id,sqlc.arg(actor_id),child.next_room_seq,CASE WHEN sqlc.arg(has_left)::boolean THEN clock_timestamp() ELSE NULL END,child.next_room_seq,membership.membership_epoch_id
FROM rooms child
JOIN room_members membership ON membership.room_id=child.parent_room_id AND membership.actor_id=sqlc.arg(actor_id)
WHERE child.parent_room_id=sqlc.arg(room_id)::text
ON CONFLICT (room_id,actor_id) DO UPDATE SET left_room_seq=excluded.left_room_seq,left_at=excluded.left_at,participation_epoch_id=excluded.participation_epoch_id,read_through_room_seq=greatest(room_member_states.read_through_room_seq,excluded.read_through_room_seq);

-- name: SetSideChatParticipationReadStates :exec
INSERT INTO room_member_states(room_id,actor_id,read_through_room_seq,left_at,left_room_seq,participation_epoch_id)
SELECT child.id,sqlc.arg(actor_id),child.next_room_seq,CASE WHEN sqlc.arg(has_left)::boolean THEN clock_timestamp() ELSE NULL END,child.next_room_seq,membership.membership_epoch_id
FROM rooms child
JOIN room_members membership ON membership.room_id=child.id AND membership.actor_id=sqlc.arg(actor_id)
WHERE child.side_chat_of_room_id=sqlc.arg(room_id)::text
  AND child.side_chat_kind='standard'
  AND child.deleted_at IS NULL
ON CONFLICT (room_id,actor_id) DO UPDATE SET left_room_seq=excluded.left_room_seq,left_at=excluded.left_at,participation_epoch_id=excluded.participation_epoch_id,read_through_room_seq=greatest(room_member_states.read_through_room_seq,excluded.read_through_room_seq);

-- name: SetBtwSideChatParticipationReadStates :exec
INSERT INTO public.room_member_states(room_id,actor_id,read_through_room_seq,left_at,left_room_seq,participation_epoch_id)
SELECT child.id,sqlc.arg(actor_id),child.next_room_seq,CASE WHEN sqlc.arg(has_left)::boolean THEN clock_timestamp() ELSE NULL END,child.next_room_seq,membership.membership_epoch_id
FROM public.rooms child
JOIN public.room_members membership ON membership.room_id=child.id AND membership.actor_id=sqlc.arg(actor_id)
WHERE child.side_chat_of_room_id=sqlc.arg(room_id)::text
  AND child.side_chat_kind='btw'
  AND child.owner_human_actor_id=sqlc.arg(human_actor_id)::text
  AND child.deleted_at IS NULL
  AND child.deletion_started_at IS NULL
ON CONFLICT (room_id,actor_id) DO UPDATE SET left_room_seq=excluded.left_room_seq,left_at=excluded.left_at,participation_epoch_id=excluded.participation_epoch_id,read_through_room_seq=greatest(room_member_states.read_through_room_seq,excluded.read_through_room_seq);

-- name: ListActiveSideChatIDsForParticipation :many
SELECT id
FROM public.rooms
WHERE side_chat_of_room_id = sqlc.arg(parent_room_id)::text
  AND deleted_at IS NULL
  AND deletion_started_at IS NULL
  AND (
    side_chat_kind = 'standard'
    OR (side_chat_kind = 'btw' AND owner_human_actor_id = sqlc.arg(human_actor_id)::text)
  )
ORDER BY id ASC;

-- name: ListHumanAnotherMeActorIDs :many
SELECT reg.actor_id
FROM public.agent_registrations reg
WHERE reg.tenant_id = sqlc.arg(tenant_id)::text
  AND reg.agent_type = 'anotherme'
  AND reg.represented_human_actor_id = sqlc.arg(human_actor_id)::text
  AND (
    reg.status = 'active'
    OR EXISTS (
      SELECT 1 FROM public.room_members m
      WHERE m.tenant_id = reg.tenant_id AND m.actor_id = reg.actor_id
    )
  )
ORDER BY reg.actor_id ASC;

-- name: RefreshRoomMemberJoinedAtForParticipation :exec
UPDATE public.room_members
SET joined_at = GREATEST(joined_at, clock_timestamp()),
    updated_at = GREATEST(updated_at, clock_timestamp())
WHERE actor_id = sqlc.arg(actor_id)::text
  AND (
    room_id = sqlc.arg(room_id)::text
    OR room_id IN (
      SELECT sc.id
      FROM public.rooms sc
      WHERE sc.side_chat_of_room_id = sqlc.arg(room_id)::text
        AND sc.deleted_at IS NULL
        AND sc.deletion_started_at IS NULL
        AND (
          sc.side_chat_kind = 'standard'
          OR (sc.side_chat_kind = 'btw' AND sc.owner_human_actor_id = sqlc.arg(human_actor_id)::text)
        )
    )
  );

-- name: AdvanceRoomParticipationEventFloors :exec
INSERT INTO public.room_membership_event_floors(membership_epoch_id, room_id, floor_room_seq, updated_at)
SELECT membership.membership_epoch_id,
       target.id,
       CASE
         WHEN target.id = sqlc.arg(room_id)::text THEN
           GREATEST(
             sqlc.arg(room_seq)::bigint,
             coalesce((SELECT max(e.room_seq) FROM public.room_events e WHERE e.room_id = target.id AND e.tenant_id = target.tenant_id), 0)::bigint
           )
         ELSE
           coalesce((SELECT max(e.room_seq) FROM public.room_events e WHERE e.room_id = target.id AND e.tenant_id = target.tenant_id), 0)::bigint
       END,
       clock_timestamp()
FROM public.room_members membership
JOIN public.rooms target
  ON (
    target.id = membership.room_id
    OR (
      target.parent_room_id = membership.room_id
      AND target.tenant_id = membership.tenant_id
      AND target.deleted_at IS NULL
      AND target.side_chat_kind <> 'btw'
    )
  )
WHERE membership.actor_id = sqlc.arg(actor_id)::text
  AND (
    membership.room_id = sqlc.arg(room_id)::text
    OR membership.room_id IN (
      SELECT sc.id
      FROM public.rooms sc
      WHERE sc.side_chat_of_room_id = sqlc.arg(room_id)::text
        AND sc.deleted_at IS NULL
        AND sc.deletion_started_at IS NULL
        AND (
          sc.side_chat_kind = 'standard'
          OR (sc.side_chat_kind = 'btw' AND sc.owner_human_actor_id = sqlc.arg(human_actor_id)::text)
        )
    )
  )
ON CONFLICT (membership_epoch_id, room_id) DO UPDATE
SET floor_room_seq = GREATEST(
      public.room_membership_event_floors.floor_room_seq,
      EXCLUDED.floor_room_seq
    ),
    updated_at = GREATEST(
      COALESCE(public.room_membership_event_floors.updated_at, '-infinity'::timestamptz),
      clock_timestamp()
    );

-- name: ReactivateSuspendedMetaContextsForParticipation :exec
WITH reactivated AS (
  UPDATE public.agent_execution_contexts
  SET target_residency = 'active',
      state_revision = state_revision + 1,
      updated_at = clock_timestamp()
  WHERE agent_actor_id = sqlc.arg(agent_actor_id)::text
    AND context_kind = 'meta'
    AND room_id = ANY(sqlc.arg(room_ids)::text[])
    AND target_residency = 'suspended'
    AND terminal_reason IS NULL
  RETURNING room_id
)
INSERT INTO public.agent_execution_contexts(
  context_key, tenant_id, agent_actor_id, agent_management_id,
  context_kind, room_id, room_kind, membership_epoch_id, target_residency
)
SELECT format('[%s,%s,%s,%s]',
         to_json('meta'::text),
         to_json(registration.agent_management_id),
         to_json('room'::text),
         to_json(membership.room_id)),
       registration.tenant_id,
       registration.actor_id,
       registration.agent_management_id,
       'meta',
       membership.room_id,
       CASE WHEN EXISTS (
         SELECT 1
         FROM public.rooms direct
         LEFT JOIN public.rooms parent
           ON parent.id = direct.side_chat_of_room_id
          AND parent.tenant_id = direct.tenant_id
         WHERE direct.id = membership.room_id
           AND direct.tenant_id = registration.tenant_id
           AND (
             direct.direct_agent_actor_id IS NOT NULL
             OR direct.channel_agent_actor_id IS NOT NULL
             OR (
               direct.side_chat_of_room_id IS NOT NULL
               AND parent.direct_agent_actor_id IS NOT NULL
               AND (
                 direct.side_chat_kind = 'standard'
                 OR (
                   parent.direct_agent_actor_id = registration.actor_id
                   AND parent.direct_human_actor_id = direct.owner_human_actor_id
                 )
               )
             )
           )
       ) THEN 'direct' ELSE 'collaboration' END,
       membership.membership_epoch_id,
       'active'
FROM public.agent_registrations registration
JOIN public.active_room_members membership
  ON membership.actor_id = registration.actor_id
 AND membership.tenant_id = registration.tenant_id
WHERE registration.actor_id = sqlc.arg(agent_actor_id)::text
  AND registration.agent_management_id IS NOT NULL
  AND registration.status = 'active'
  AND membership.room_id = ANY(sqlc.arg(room_ids)::text[])
  AND room_actor_participating(membership.room_id, membership.actor_id)
  AND NOT EXISTS (
    SELECT 1
    FROM public.work_item_room_links work_link
    JOIN public.work_items task
      ON task.id = work_link.work_item_id
     AND task.tenant_id = work_link.tenant_id
     AND task.kind = 'task'
    WHERE work_link.room_id = membership.room_id
      AND work_link.tenant_id = membership.tenant_id
      AND work_link.link_type = 'work'
  )
  AND NOT EXISTS (
    SELECT 1
    FROM public.agent_execution_contexts existing
    WHERE existing.agent_actor_id = registration.actor_id
      AND existing.context_kind = 'meta'
      AND existing.room_id = membership.room_id
  )
ON CONFLICT DO NOTHING;
