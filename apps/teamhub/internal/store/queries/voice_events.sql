-- name: ListVoiceEventCaptureIDs :many
-- The Captures an event snapshot carries, oldest first: the newest, every one
-- still on screen as in progress (recording, finalizing, recovering, or
-- finalized while its transcript Document is completing), and every one that
-- changed after the newest started, so a Capture's last change still reaches
-- the stream once a newer Capture exists. Older settled Captures no longer
-- change on screen.
WITH newest AS (
  SELECT id,created_at FROM capture_sessions WHERE voice_session_id=$1
  ORDER BY created_at DESC,id DESC LIMIT 1
)
SELECT capture.id FROM capture_sessions capture, newest
WHERE capture.voice_session_id=$1
  AND (capture.id=newest.id OR capture.updated_at>=newest.created_at
    OR capture.status IN ('starting','recording','finalizing','recovering')
    OR (capture.status='finalized' AND capture.transcript_document_version_id IS NULL
        AND capture.voice_completion_failed_at IS NULL))
ORDER BY capture.created_at,capture.id;

-- name: GetVoiceTranscriptSeq :one
-- The VoiceSession's largest transcript seq. Writers draw seq while holding
-- the VoiceSession row lock, so every segment committed after this read has
-- a larger seq.
SELECT coalesce(max(seq),0)::bigint FROM voice_transcript_segments WHERE voice_session_id=$1;

-- name: GetVoiceStreamState :one
-- One read per SSE heartbeat: the login session still owns the session and
-- its active non-departed root Room membership, enterprise access, and rejoin
-- floor hold, and no active Capture is globally hidden.
SELECT voice.latest_partial_updated_at
FROM public.voice_sessions voice
JOIN public.rooms room
  ON room.id = voice.room_id
 AND room.tenant_id = voice.tenant_id
 AND room.deleted_at IS NULL
 AND room.deletion_started_at IS NULL
JOIN public.rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = room.tenant_id
 AND access_room.parent_room_id IS NULL
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
JOIN public.actors caller
  ON caller.id = voice.created_by_actor_id
 AND caller.tenant_id = voice.tenant_id
 AND caller.account_id = sqlc.arg(account_id)::text
 AND caller.kind = 'human'
JOIN public.room_members membership
  ON membership.tenant_id = voice.tenant_id
 AND membership.room_id = access_room.id
 AND membership.actor_id = caller.id
LEFT JOIN public.room_membership_event_floors parent_floor
  ON parent_floor.membership_epoch_id = membership.membership_epoch_id
 AND parent_floor.room_id = access_room.id
LEFT JOIN public.room_membership_event_floors room_floor
  ON room_floor.membership_epoch_id = membership.membership_epoch_id
 AND room_floor.room_id = room.id
WHERE voice.id = sqlc.arg(voice_session_id)::text
  AND voice.auth_session_id = sqlc.arg(auth_session_id)::text
  AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = caller.id)
  AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = caller.id)
  AND NOT EXISTS (
      SELECT 1 FROM public.room_member_states departed
      WHERE departed.room_id = membership.room_id
        AND departed.actor_id = membership.actor_id
        AND departed.participation_epoch_id = membership.membership_epoch_id
        AND departed.left_at IS NOT NULL
  )
  AND NOT EXISTS (
      SELECT 1 FROM public.enterprise_memberships em
      WHERE em.tenant_id = caller.tenant_id
        AND em.status IN ('suspended', 'offboarded')
        AND (em.actor_id = caller.id OR (caller.account_id IS NOT NULL AND em.account_id = caller.account_id))
  )
  AND NOT EXISTS (
      SELECT 1 FROM public.capture_sessions hc
      WHERE hc.voice_session_id = voice.id
        AND hc.status IN ('starting', 'recording', 'finalizing')
        AND hc.hidden_at IS NOT NULL
  )
  AND (
      (coalesce(parent_floor.floor_room_seq, 0) = 0 AND coalesce(room_floor.floor_room_seq, 0) = 0 AND parent_floor.updated_at IS NULL AND room_floor.updated_at IS NULL)
      OR (
          parent_floor.updated_at IS NULL
          AND room_floor.updated_at IS NULL
          AND NOT EXISTS (
              SELECT 1 FROM public.room_member_states pd
              WHERE pd.room_id = membership.room_id AND pd.actor_id = membership.actor_id
                AND pd.left_at IS NOT NULL AND pd.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
          )
          AND NOT EXISTS (
              SELECT 1 FROM public.room_events pr
              WHERE pr.room_id = membership.room_id AND pr.tenant_id = membership.tenant_id
                AND pr.event_type = 'room.member.removed' AND pr.resource_id = membership.actor_id
                AND pr.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
          )
          AND NOT EXISTS (
              SELECT 1 FROM public.room_events pl
              WHERE pl.room_id = membership.room_id AND pl.tenant_id = membership.tenant_id
                AND pl.event_type = 'room.participation.changed' AND pl.resource_id = membership.actor_id
                AND pl.payload ->> 'status' = 'left' AND pl.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
          )
          AND NOT EXISTS (
              SELECT 1 FROM public.room_events pa
              WHERE pa.room_id = membership.room_id AND pa.tenant_id = membership.tenant_id
                AND pa.event_type = 'room.member.added' AND pa.resource_id = membership.actor_id
              OFFSET 1 LIMIT 1
          )
      )
      OR voice.created_at >= GREATEST(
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
      OR EXISTS (
          SELECT 1 FROM public.capture_sessions cap
          WHERE cap.voice_session_id = voice.id AND cap.hidden_at IS NULL
            AND coalesce(room_floor.floor_room_seq, 0) > 0
            AND COALESCE((
                SELECT cap_ev.room_seq > coalesce(room_floor.floor_room_seq, 0)
                FROM public.room_events cap_ev
                WHERE cap_ev.room_id = cap.room_id AND cap_ev.tenant_id = cap.tenant_id
                  AND cap_ev.event_type = 'capture.session.changed'
                  AND cap_ev.payload ->> 'status' = 'starting'
                  AND cap_ev.resource_id = cap.id
                ORDER BY cap_ev.room_seq ASC LIMIT 1
            ), false)
      )
  )
  AND (
      voice.purpose = 'hardware_control'
      OR coalesce(room.direct_agent_actor_id, room.channel_agent_actor_id) IS NULL
      OR EXISTS (
          SELECT 1 FROM public.agent_registrations registration
          WHERE registration.actor_id = coalesce(room.direct_agent_actor_id, room.channel_agent_actor_id)
            AND registration.tenant_id = room.tenant_id AND registration.status = 'active'
      )
  );

-- name: ListVoiceTranscriptEventsAfterSeq :many
SELECT segment.id, segment.event_id, segment.voice_session_id,
       coalesce(segment.capture_session_id, '')::text AS capture_session_id,
       segment.media_epoch, segment.lane, segment.start_offset_ms, segment.end_offset_ms,
       segment.text, segment.speaker_id, segment.kind, segment.accepted_at,
       segment.accepted_at::timestamptz AS updated_at, segment.seq
FROM public.voice_transcript_segments segment
JOIN public.voice_sessions voice ON voice.id = segment.voice_session_id
JOIN public.rooms room
  ON room.id = voice.room_id
 AND room.tenant_id = voice.tenant_id
 AND room.deleted_at IS NULL
 AND room.deletion_started_at IS NULL
JOIN public.rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = room.tenant_id
 AND access_room.parent_room_id IS NULL
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
JOIN public.actors caller
  ON caller.id = voice.created_by_actor_id
 AND caller.tenant_id = voice.tenant_id
 AND caller.account_id = sqlc.arg(account_id)::text
 AND caller.kind = 'human'
JOIN public.room_members membership
  ON membership.tenant_id = voice.tenant_id
 AND membership.room_id = access_room.id
 AND membership.actor_id = caller.id
LEFT JOIN public.room_membership_event_floors parent_floor
  ON parent_floor.membership_epoch_id = membership.membership_epoch_id
 AND parent_floor.room_id = access_room.id
LEFT JOIN public.room_membership_event_floors room_floor
  ON room_floor.membership_epoch_id = membership.membership_epoch_id
 AND room_floor.room_id = room.id
LEFT JOIN public.capture_sessions cap
  ON cap.id = segment.capture_session_id
 AND cap.tenant_id = voice.tenant_id
WHERE voice.id = sqlc.arg(voice_session_id)::text
  AND segment.lane = 'live'
  AND segment.seq > sqlc.arg(after_seq)::bigint
  AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = caller.id)
  AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = caller.id)
  AND NOT EXISTS (
      SELECT 1 FROM public.room_member_states departed
      WHERE departed.room_id = membership.room_id
        AND departed.actor_id = membership.actor_id
        AND departed.participation_epoch_id = membership.membership_epoch_id
        AND departed.left_at IS NOT NULL
  )
  AND NOT EXISTS (
      SELECT 1 FROM public.enterprise_memberships em
      WHERE em.tenant_id = caller.tenant_id
        AND em.status IN ('suspended', 'offboarded')
        AND (em.actor_id = caller.id OR (caller.account_id IS NOT NULL AND em.account_id = caller.account_id))
  )
  AND (segment.capture_session_id IS NULL OR (cap.id IS NOT NULL AND cap.hidden_at IS NULL))
  AND (
      (coalesce(parent_floor.floor_room_seq, 0) = 0 AND coalesce(room_floor.floor_room_seq, 0) = 0 AND parent_floor.updated_at IS NULL AND room_floor.updated_at IS NULL)
      OR (
          parent_floor.updated_at IS NULL
          AND room_floor.updated_at IS NULL
          AND NOT EXISTS (
              SELECT 1 FROM public.room_member_states pd
              WHERE pd.room_id = membership.room_id AND pd.actor_id = membership.actor_id
                AND pd.left_at IS NOT NULL AND pd.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
          )
          AND NOT EXISTS (
              SELECT 1 FROM public.room_events pr
              WHERE pr.room_id = membership.room_id AND pr.tenant_id = membership.tenant_id
                AND pr.event_type = 'room.member.removed' AND pr.resource_id = membership.actor_id
                AND pr.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
          )
          AND NOT EXISTS (
              SELECT 1 FROM public.room_events pl
              WHERE pl.room_id = membership.room_id AND pl.tenant_id = membership.tenant_id
                AND pl.event_type = 'room.participation.changed' AND pl.resource_id = membership.actor_id
                AND pl.payload ->> 'status' = 'left' AND pl.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
          )
          AND NOT EXISTS (
              SELECT 1 FROM public.room_events pa
              WHERE pa.room_id = membership.room_id AND pa.tenant_id = membership.tenant_id
                AND pa.event_type = 'room.member.added' AND pa.resource_id = membership.actor_id
              OFFSET 1 LIMIT 1
          )
      )
      OR CASE
          WHEN segment.capture_session_id IS NOT NULL AND coalesce(room_floor.floor_room_seq, 0) > 0 THEN
              COALESCE((
                  SELECT cap_ev.room_seq > coalesce(room_floor.floor_room_seq, 0)
                  FROM public.room_events cap_ev
                  WHERE cap_ev.room_id = cap.room_id AND cap_ev.tenant_id = cap.tenant_id
                    AND cap_ev.event_type = 'capture.session.changed'
                    AND cap_ev.payload ->> 'status' = 'starting'
                    AND cap_ev.resource_id = cap.id
                  ORDER BY cap_ev.room_seq ASC LIMIT 1
              ), cap.created_at >= GREATEST(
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
              ))
          WHEN segment.capture_session_id IS NOT NULL THEN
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
          ELSE
              voice.created_at >= GREATEST(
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
              AND segment.accepted_at >= GREATEST(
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
ORDER BY segment.seq
LIMIT 101;
