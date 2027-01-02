-- name: GetVoiceLiveReplyAgent :one
-- The live reply speaks as the Agent of an Agent direct Room, otherwise as the
-- Human's own AnotherMe when it is an active member of the Room.
SELECT agent.id,agent.tenant_id,agent.kind,agent.display_name,agent.account_id,agent.handle,agent.created_at,
       registration.agent_type
FROM actors agent
JOIN agent_registrations registration
  ON registration.actor_id=agent.id AND registration.tenant_id=agent.tenant_id AND registration.status='active'
JOIN active_room_members membership
  ON membership.room_id=sqlc.arg(room_id)::text AND membership.actor_id=agent.id
WHERE agent.kind='agent'
  AND agent.id=coalesce(
    (SELECT direct.direct_agent_actor_id FROM rooms direct
     WHERE direct.id=sqlc.arg(room_id)::text AND direct.direct_human_actor_id=sqlc.arg(human_actor_id)::text),
    (SELECT another_me.actor_id FROM agent_registrations another_me
     WHERE another_me.represented_human_actor_id=sqlc.arg(human_actor_id)::text
       AND another_me.agent_type='anotherme' AND another_me.status='active'
     ORDER BY another_me.actor_id LIMIT 1)
  );

-- name: GetVoiceLiveSessionForTurn :one
SELECT voice.id
FROM voice_sessions voice
WHERE voice.id=sqlc.arg(voice_session_id)::text
  AND voice.created_by_actor_id=sqlc.arg(actor_id)::text
  AND voice.room_id=sqlc.arg(room_id)::text
  AND voice.purpose='chat_live'
  AND voice.status IN ('provisioning','connected','reconnecting') AND voice.live_lease_until>clock_timestamp();

-- name: CreateVoiceLiveTurn :execrows
INSERT INTO voice_live_turns(voice_session_id,turn_id,human_message_id)
VALUES (sqlc.arg(voice_session_id)::text,sqlc.arg(turn_id)::text,sqlc.arg(human_message_id)::text)
ON CONFLICT DO NOTHING;

-- name: LockVoiceLiveTurn :one
SELECT * FROM voice_live_turns
WHERE voice_session_id=sqlc.arg(voice_session_id)::text AND turn_id=sqlc.arg(turn_id)::text
FOR UPDATE;

-- name: GetVoiceLiveReply :one
SELECT message_id FROM voice_live_replies
WHERE voice_session_id=sqlc.arg(voice_session_id)::text AND event_id=sqlc.arg(event_id)::text;

-- name: CreateVoiceLiveReply :exec
INSERT INTO voice_live_replies(voice_session_id,event_id,turn_id,message_id)
VALUES (sqlc.arg(voice_session_id)::text,sqlc.arg(event_id)::text,sqlc.arg(turn_id)::text,sqlc.arg(message_id)::text);

-- name: CancelVoiceLiveMessageForRoomAgents :exec
-- A live turn is answered by the live model; reuse Stop's cancellation fact so
-- no Room Agent accepts it while it stays in ordinary Room history.
INSERT INTO room_agent_message_cancellations(tenant_id,room_id,agent_actor_id,message_id)
SELECT message.tenant_id,message.room_id,membership.actor_id,message.id
FROM messages message
JOIN active_room_members membership
  ON membership.room_id=coalesce((SELECT parent_room_id FROM rooms WHERE id=message.room_id),message.room_id)
JOIN actors agent ON agent.id=membership.actor_id AND agent.tenant_id=message.tenant_id AND agent.kind='agent'
WHERE message.id=sqlc.arg(message_id)::text
ON CONFLICT DO NOTHING;

-- name: GetVoiceLiveToolCall :one
SELECT output,request_hash,state,name FROM voice_live_tool_calls
WHERE voice_session_id=sqlc.arg(voice_session_id)::text AND call_id=sqlc.arg(call_id)::text;

-- name: ClaimVoiceLiveToolCall :execrows
-- Admission commits before external effects. Retries never execute a sent call twice.
INSERT INTO voice_live_tool_calls(voice_session_id,call_id,turn_id,name,arguments,request_hash)
SELECT voice.id,sqlc.arg(call_id)::text,sqlc.arg(turn_id)::text,sqlc.arg(name)::text,
 sqlc.arg(arguments)::text,sqlc.arg(request_hash)::text
FROM voice_sessions voice
WHERE voice.id=sqlc.arg(voice_session_id)::text AND voice.purpose='chat_live'
 AND voice.status IN ('provisioning','connected','reconnecting')
 AND voice.live_lease_until>clock_timestamp()
ON CONFLICT DO NOTHING;

-- name: CompleteVoiceLiveToolCall :exec
UPDATE voice_live_tool_calls SET output=sqlc.arg(output)::text,state=sqlc.arg(state)::text
WHERE voice_session_id=sqlc.arg(voice_session_id)::text AND call_id=sqlc.arg(call_id)::text;

-- name: ListVoiceLiveUncertainOperations :many
SELECT call_id,name,arguments,state,created_at FROM voice_live_tool_calls
WHERE voice_session_id=sqlc.arg(voice_session_id)::text AND state<>'completed'
ORDER BY created_at,call_id LIMIT 20;

-- name: FindVoiceLiveRoomsForAccount :many
-- Rooms the Human can post in, matched by Room name or direct peer name.
SELECT room.id,
  coalesce(nullif(coalesce(direct_peer.display_name,''),''),room.name)::text AS name
FROM rooms room
JOIN actors caller ON caller.tenant_id=room.tenant_id AND caller.id=sqlc.arg(human_actor_id)::text AND caller.kind='human'
JOIN active_room_members membership ON membership.room_id=room.id AND membership.actor_id=caller.id
LEFT JOIN room_member_states participation
  ON participation.room_id=room.id AND participation.actor_id=caller.id
 AND participation.participation_epoch_id=membership.membership_epoch_id
LEFT JOIN rooms direct ON direct.id=room.id
LEFT JOIN actors direct_peer ON direct_peer.id=direct.direct_agent_actor_id AND direct_peer.tenant_id=direct.tenant_id
WHERE room.deleted_at IS NULL AND room.deletion_started_at IS NULL
  AND participation.left_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM rooms thread WHERE thread.id=room.id AND thread.parent_room_id IS NOT NULL)
  -- Task Work Rooms are never listed, as in the Room list.
  AND NOT EXISTS (SELECT 1 FROM work_item_room_links work WHERE work.room_id=room.id AND work.link_type='work')
  AND strpos(lower(coalesce(direct_peer.display_name,'') || ' ' || room.name),
    lower(sqlc.arg(query)::text))>0
ORDER BY room.updated_at DESC,room.id
LIMIT 10;

-- name: GetVoiceLiveReplySessionContext :one
-- A reply may still be saved shortly after its session closed: the Human can
-- exit Voice Mode while the last answer plays. Active root-room membership,
-- participation, /btw ownership, and active enterprise membership are required.
SELECT voice.*,actor.account_id
FROM public.voice_sessions voice
JOIN public.rooms room ON room.id=voice.room_id AND room.tenant_id=voice.tenant_id
 AND room.deleted_at IS NULL AND room.deletion_started_at IS NULL
JOIN public.rooms access_room ON access_room.id=COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id=room.tenant_id AND access_room.parent_room_id IS NULL
 AND access_room.deleted_at IS NULL AND access_room.deletion_started_at IS NULL
JOIN public.actors actor ON actor.id=voice.created_by_actor_id AND actor.tenant_id=voice.tenant_id AND actor.kind='human'
JOIN public.room_members member ON member.tenant_id=voice.tenant_id
 AND member.room_id=access_room.id AND member.actor_id=actor.id
WHERE voice.id=sqlc.arg(voice_session_id)::text AND voice.purpose='chat_live'
  AND (room.side_chat_kind<>'btw' OR room.owner_human_actor_id=actor.id)
  AND (access_room.side_chat_kind<>'btw' OR access_room.owner_human_actor_id=actor.id)
  AND NOT EXISTS (SELECT 1 FROM public.room_member_states departed WHERE departed.room_id=member.room_id AND departed.actor_id=member.actor_id AND departed.participation_epoch_id=member.membership_epoch_id AND departed.left_at IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM public.enterprise_memberships em WHERE em.tenant_id=actor.tenant_id AND em.status IN ('suspended','offboarded') AND (em.actor_id=actor.id OR (actor.account_id IS NOT NULL AND em.account_id=actor.account_id)))
  AND (voice.status IN ('provisioning','connected','reconnecting','closing')
    OR (voice.status='closed' AND voice.closed_at > now() - interval '60 seconds'));

-- name: ListVoiceLiveRoomRuns :many
-- Room Agent Runs of this Room that are unfinished or started since the given time.
SELECT run.run_id,run.status,run.created_at,run.finished_at,actor.display_name
FROM agent_local_runs run
JOIN agent_execution_contexts context ON context.context_key=run.context_key
JOIN actors actor ON actor.id=context.agent_actor_id AND actor.tenant_id=context.tenant_id
WHERE context.tenant_id=sqlc.arg(tenant_id)::text
  AND context.room_id=sqlc.arg(room_id)::text
  AND context.context_kind='meta'
  AND (run.created_at >= sqlc.arg(since)::timestamptz OR run.status IN ('queued','running'))
ORDER BY run.created_at DESC,run.run_id DESC
LIMIT 50;

-- name: GetVoiceLiveRoomLabel :one
-- The name the Human sees for a Room: the other side of a direct Room, else its name.
SELECT coalesce(agent_peer.display_name,room.name)::text AS label
FROM rooms room
LEFT JOIN rooms direct ON direct.id=room.id
LEFT JOIN actors agent_peer ON agent_peer.id=direct.direct_agent_actor_id AND agent_peer.tenant_id=direct.tenant_id
WHERE room.id=sqlc.arg(room_id)::text;

-- name: ListVoiceLiveDocumentImages :many
-- Images the Document's body references, in Asset ID order. The caller has
-- already checked the Human can read the Document.
SELECT asset.filename
FROM document_bodies body
JOIN document_assets asset
  ON asset.id=ANY(body.asset_ids) AND asset.document_id=body.document_id
 AND asset.media_type LIKE 'image/%'
WHERE body.document_id=sqlc.arg(document_id)::text
ORDER BY asset.id
LIMIT 20;

-- name: ListVoiceLiveTodayMessages :many
-- Conversation Messages since the given time in active root Rooms (and depth-1
-- Threads) where the Human actively participates above any rejoin floor.
SELECT message.body,message.created_at,author.display_name AS author,room.name AS room_name,
       coalesce(direct_peer.display_name,'')::text AS direct_peer
FROM public.messages message
JOIN public.rooms room ON room.id=message.room_id AND room.tenant_id=message.tenant_id
 AND room.deleted_at IS NULL AND room.deletion_started_at IS NULL
JOIN public.rooms access_room ON access_room.id=COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id=room.tenant_id AND access_room.parent_room_id IS NULL
 AND access_room.deleted_at IS NULL AND access_room.deletion_started_at IS NULL
JOIN public.actors caller ON caller.id=sqlc.arg(human_actor_id)::text
 AND caller.tenant_id=message.tenant_id AND caller.kind='human'
JOIN public.room_members membership ON membership.tenant_id=message.tenant_id
 AND membership.room_id=access_room.id AND membership.actor_id=caller.id
LEFT JOIN public.room_membership_event_floors parent_floor ON parent_floor.membership_epoch_id=membership.membership_epoch_id AND parent_floor.room_id=access_room.id
LEFT JOIN public.room_membership_event_floors room_floor ON room_floor.membership_epoch_id=membership.membership_epoch_id AND room_floor.room_id=room.id
JOIN public.actors author ON author.id=message.author_actor_id AND author.tenant_id=message.tenant_id
LEFT JOIN public.actors direct_peer ON direct_peer.id=access_room.direct_agent_actor_id AND direct_peer.tenant_id=access_room.tenant_id
WHERE message.tenant_id=sqlc.arg(tenant_id)::text
  AND message.created_at >= sqlc.arg(since)::timestamptz
  AND message.message_kind='conversation' AND btrim(message.body)<>''
  AND (room.side_chat_kind<>'btw' OR room.owner_human_actor_id=caller.id)
  AND (access_room.side_chat_kind<>'btw' OR access_room.owner_human_actor_id=caller.id)
  AND NOT EXISTS (SELECT 1 FROM public.room_member_states departed WHERE departed.room_id=membership.room_id AND departed.actor_id=membership.actor_id AND departed.participation_epoch_id=membership.membership_epoch_id AND departed.left_at IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM public.enterprise_memberships em WHERE em.tenant_id=caller.tenant_id AND em.status IN ('suspended','offboarded') AND (em.actor_id=caller.id OR (caller.account_id IS NOT NULL AND em.account_id=caller.account_id)))
  AND ((coalesce(parent_floor.floor_room_seq,0)=0 AND coalesce(room_floor.floor_room_seq,0)=0 AND parent_floor.updated_at IS NULL AND room_floor.updated_at IS NULL)
    OR (parent_floor.updated_at IS NULL AND room_floor.updated_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.room_member_states pd WHERE pd.room_id=membership.room_id AND pd.actor_id=membership.actor_id AND pd.left_at IS NOT NULL AND pd.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id)
      AND NOT EXISTS (SELECT 1 FROM public.room_events pr WHERE pr.room_id=membership.room_id AND pr.tenant_id=membership.tenant_id AND pr.event_type='room.member.removed' AND pr.resource_id=membership.actor_id AND pr.room_seq<=coalesce(parent_floor.floor_room_seq,0))
      AND NOT EXISTS (SELECT 1 FROM public.room_events pl WHERE pl.room_id=membership.room_id AND pl.tenant_id=membership.tenant_id AND pl.event_type='room.participation.changed' AND pl.resource_id=membership.actor_id AND pl.payload->>'status'='left' AND pl.room_seq<=coalesce(parent_floor.floor_room_seq,0))
      AND NOT EXISTS (SELECT 1 FROM public.room_events pa WHERE pa.room_id=membership.room_id AND pa.tenant_id=membership.tenant_id AND pa.event_type='room.member.added' AND pa.resource_id=membership.actor_id OFFSET 1 LIMIT 1))
    OR CASE
      WHEN coalesce(room_floor.floor_room_seq,0)>0 AND message.room_seq IS NOT NULL THEN message.room_seq>coalesce(room_floor.floor_room_seq,0)
      WHEN coalesce(room_floor.floor_room_seq,0)>0 AND message.room_seq IS NULL THEN COALESCE((SELECT ev.room_seq>coalesce(room_floor.floor_room_seq,0) FROM public.room_events ev WHERE ev.tenant_id=message.tenant_id AND ev.room_id=message.room_id AND ev.event_type='message.created' AND ev.resource_id=message.id ORDER BY ev.room_seq ASC LIMIT 1),message.created_at>=GREATEST(membership.joined_at,COALESCE(parent_floor.updated_at,membership.joined_at),COALESCE(room_floor.updated_at,membership.joined_at),COALESCE((SELECT MAX(rejoin_ev.occurred_at) FROM public.room_events rejoin_ev WHERE rejoin_ev.room_id=membership.room_id AND rejoin_ev.tenant_id=membership.tenant_id AND rejoin_ev.resource_id=membership.actor_id AND rejoin_ev.room_seq<=coalesce(parent_floor.floor_room_seq,0) AND rejoin_ev.event_type=ANY(ARRAY['room.member.removed'::text,'room.participation.changed'::text,'room.member.added'::text]) AND (rejoin_ev.event_type<>'room.participation.changed'::text OR rejoin_ev.payload->>'status' IN ('left','joined'))),membership.joined_at)))
      ELSE message.created_at>=GREATEST(membership.joined_at,COALESCE(parent_floor.updated_at,membership.joined_at),COALESCE(room_floor.updated_at,membership.joined_at),COALESCE((SELECT MAX(rejoin_ev.occurred_at) FROM public.room_events rejoin_ev WHERE rejoin_ev.room_id=membership.room_id AND rejoin_ev.tenant_id=membership.tenant_id AND rejoin_ev.resource_id=membership.actor_id AND rejoin_ev.room_seq<=coalesce(parent_floor.floor_room_seq,0) AND rejoin_ev.event_type=ANY(ARRAY['room.member.removed'::text,'room.participation.changed'::text,'room.member.added'::text]) AND (rejoin_ev.event_type<>'room.participation.changed'::text OR rejoin_ev.payload->>'status' IN ('left','joined'))),membership.joined_at))
    END)
  AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs withdrawn WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=message.id AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE))
  AND NOT EXISTS (SELECT 1 FROM work_item_room_links work WHERE work.room_id IN (room.id, access_room.id) AND work.link_type='work')
ORDER BY message.created_at DESC,message.id DESC
LIMIT 15;

-- name: GetVoiceLiveUserMemory :one
-- The user's name and latest memory.md, for the live voice to know who it
-- talks to without a lookup.
SELECT actor.display_name,
  coalesce(memory.markdown,'')::text AS markdown
FROM actors actor
LEFT JOIN LATERAL (
  SELECT revision.markdown FROM user_memory_revisions revision
  WHERE revision.tenant_id=actor.tenant_id AND revision.owner_actor_id=actor.id
  ORDER BY revision.version DESC LIMIT 1
) memory ON true
WHERE actor.id=sqlc.arg(actor_id)::text AND actor.tenant_id=sqlc.arg(tenant_id)::text;

-- name: ListVoiceLiveKnownAddresses :many
-- Where the user's email addresses are written, for the live voice to check a
-- recipient it heard against: their own (login, connected Gmail, Profile)
-- first, then the emails they sent from Linger, newest first. The caller
-- reads the addresses out of each text.
SELECT known.kind::text AS kind, known.text::text AS text
FROM (
  SELECT 0 AS rank, 'own' AS kind, coalesce(account.email,'') AS text, NULL::timestamptz AS at
  FROM actors actor JOIN accounts account ON account.id=actor.account_id
  WHERE actor.id=sqlc.arg(actor_id)::text AND actor.tenant_id=sqlc.arg(tenant_id)::text
  UNION ALL
  SELECT 0, 'own', coalesce(connection.identity_label,''), NULL
  FROM actors actor
  JOIN external_connections connection ON connection.account_id=actor.account_id
    AND connection.provider='gmail' AND connection.status='active'
  WHERE actor.id=sqlc.arg(actor_id)::text AND actor.tenant_id=sqlc.arg(tenant_id)::text
  UNION ALL
  SELECT 0, 'own', revision.markdown, NULL
  FROM personal_profile_currents current
  JOIN personal_profile_revisions revision ON revision.id=current.revision_id
  WHERE current.owner_actor_id=sqlc.arg(actor_id)::text AND current.tenant_id=sqlc.arg(tenant_id)::text
  UNION ALL
  (SELECT 1, 'sent', left(text.markdown, 2000), delivery.updated_at
  FROM actors actor
  JOIN mail_canvas_deliveries delivery ON delivery.account_id=actor.account_id AND delivery.status='sent'
  JOIN document_texts text ON text.document_id=delivery.document_id AND text.tenant_id=sqlc.arg(tenant_id)::text
  WHERE actor.id=sqlc.arg(actor_id)::text AND actor.tenant_id=sqlc.arg(tenant_id)::text
  ORDER BY delivery.updated_at DESC
  LIMIT 20)
) known
ORDER BY known.rank, known.at DESC NULLS LAST;

-- name: ListVoiceLiveRoomDocuments :many
-- Documents and files shared in a Room's Messages, newest first, with their
-- indexed text. Being shown in the Room is what lets its members read them.
SELECT DISTINCT ON (document.id) document.id::text AS document_id,document.title,document.format,
  coalesce(search.search_text,'')::text AS body_text,greatest(document.updated_at,(SELECT body.updated_at FROM document_bodies body WHERE body.document_id=document.id))::timestamptz AS updated_at,message.created_at AS shared_at
FROM messages message
CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(message.segments)='array' THEN message.segments ELSE '[]'::jsonb END) segment
JOIN documents document ON document.id=segment.value->>'document_id' AND document.tenant_id=message.tenant_id
  AND document.status='active'
LEFT JOIN document_texts search ON search.document_id=document.id AND search.status='ready'
WHERE message.room_id=sqlc.arg(room_id)::text
  AND message.tenant_id=sqlc.arg(tenant_id)::text
  AND segment.value->>'type' IN ('document','file')
  AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs withdrawn WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=message.id AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE))
ORDER BY document.id,message.created_at DESC
LIMIT 50;

-- name: GetVoiceLiveComputerTarget :one
SELECT registration.agent_management_id::text AS agent_management_id,
       registration.computer_id::text AS computer_id
FROM agent_registrations registration
JOIN local_computers computer ON computer.computer_id=registration.computer_id
WHERE registration.actor_id=sqlc.arg(agent_actor_id)::text
 AND registration.tenant_id=sqlc.arg(tenant_id)::text
 AND COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)=sqlc.arg(human_actor_id)::text
 AND registration.status='active' AND computer.status='online';

-- name: CountVoiceLiveTurnToolCalls :one
-- How many calls of one tool a live turn already made.
SELECT count(*)::bigint FROM voice_live_tool_calls
WHERE voice_session_id=sqlc.arg(voice_session_id)::text
  AND turn_id=sqlc.arg(turn_id)::text AND name=sqlc.arg(name)::text;

-- name: CountVoiceLiveTurnCanvasChanges :one
-- Whether a live turn wrote or changed a Gmail canvas: a send in that turn
-- would go out before the user saw the change.
SELECT count(*)::bigint FROM voice_live_tool_calls
WHERE voice_session_id=sqlc.arg(voice_session_id)::text
  AND turn_id=sqlc.arg(turn_id)::text
  AND name IN ('open_email_canvas','edit_email_canvas','attach_email_file');

-- name: GetLatestVoiceLiveToolOutput :one
-- The newest output this session returned for the tool before the call that
-- asks, such as the page the browser showed last. The asking call is already
-- claimed with no output, so it is left out.
SELECT output FROM voice_live_tool_calls
WHERE voice_session_id=sqlc.arg(voice_session_id)::text AND name=sqlc.arg(name)::text
 AND call_id<>sqlc.arg(call_id)::text
ORDER BY created_at DESC LIMIT 1;

-- name: SearchVoiceLiveMessagesForAccount :many
-- Keyword search over conversation Messages the caller actively participates in
-- across one Tenant. Parameter-gated UNION ALL branches preserve PG17 native
-- plans while enforcing active root-room depth confinement, left_at IS NULL,
-- /btw ownership, enterprise suspension exclusion, rejoin epoch floors, and
-- non-hidden Capture projection on meeting_summary.
WITH cursor_bound AS MATERIALIZED (
  SELECT created_at, id FROM public.messages
  WHERE sqlc.arg(cursor)::text <> '' AND id = sqlc.arg(cursor)::text
),
caller_rejoin_floors AS MATERIALIZED (
  SELECT f.membership_epoch_id, f.room_id, f.floor_room_seq,
         GREATEST(
           rm.joined_at,
           COALESCE(pf.updated_at, rm.joined_at),
           COALESCE(f.updated_at, rm.joined_at),
           COALESCE(
             (
               SELECT MAX(rejoin_ev.occurred_at)
               FROM public.room_events rejoin_ev
               WHERE rejoin_ev.room_id = rm.room_id
                 AND rejoin_ev.tenant_id = rm.tenant_id
                 AND rejoin_ev.resource_id = rm.actor_id
                 AND rejoin_ev.room_seq <= COALESCE(pf.floor_room_seq, 0::bigint)
                 AND rejoin_ev.event_type = ANY (ARRAY['room.member.removed'::text, 'room.participation.changed'::text, 'room.member.added'::text])
                 AND (
                   rejoin_ev.event_type <> 'room.participation.changed'::text
                   OR rejoin_ev.payload ->> 'status' IN ('left', 'joined')
                 )
             ),
             rm.joined_at
           )
         ) AS joined_at
  FROM public.room_membership_event_floors f
  JOIN public.room_members rm
    ON rm.membership_epoch_id = f.membership_epoch_id
   AND rm.tenant_id = sqlc.arg(tenant_id)::text
  JOIN public.actors a
    ON a.id = rm.actor_id
   AND a.tenant_id = rm.tenant_id
   AND a.account_id = sqlc.arg(account_id)::text
   AND a.kind = 'human'
  LEFT JOIN public.room_membership_event_floors pf
    ON pf.membership_epoch_id = rm.membership_epoch_id
   AND pf.room_id = rm.room_id
  WHERE (f.floor_room_seq > 0 OR f.updated_at IS NOT NULL OR pf.updated_at IS NOT NULL)
    AND (
      f.updated_at IS NOT NULL
      OR pf.updated_at IS NOT NULL
      OR EXISTS (
        SELECT 1 FROM public.room_member_states ps
        WHERE ps.room_id = rm.room_id AND ps.actor_id = rm.actor_id
          AND ps.left_at IS NOT NULL AND ps.participation_epoch_id IS DISTINCT FROM rm.membership_epoch_id
      )
      OR EXISTS (
        SELECT 1 FROM public.room_events pe
        WHERE pe.room_id = rm.room_id AND pe.tenant_id = rm.tenant_id
          AND pe.event_type = ANY (ARRAY['room.member.added'::text, 'room.member.removed'::text, 'room.participation.changed'::text])
          AND pe.resource_id = rm.actor_id
        HAVING count(*) FILTER (WHERE pe.event_type = 'room.member.added') >= 2
            OR bool_or(pe.event_type = 'room.member.removed' AND pe.room_seq <= COALESCE(pf.floor_room_seq, 0))
            OR bool_or(pe.event_type = 'room.participation.changed' AND pe.payload ->> 'status' = 'left' AND pe.room_seq <= COALESCE(pf.floor_room_seq, 0))
      )
    )
),
target_room AS MATERIALIZED (
  SELECT r.id AS room_id, r.tenant_id, r.name AS room_name, r.direct_agent_actor_id, r.parent_room_id, r.root_message_id,
         caller.id AS caller_id, membership.room_id AS access_room_id,
         membership.membership_epoch_id, membership.joined_at
  FROM (
    SELECT r.id, r.tenant_id, r.name, r.direct_agent_actor_id, r.parent_room_id, r.root_message_id, r.side_chat_kind, r.owner_human_actor_id FROM public.rooms r
    WHERE sqlc.arg(room_id)::text <> '' AND r.id = sqlc.arg(room_id)::text AND r.tenant_id = sqlc.arg(tenant_id)::text
      AND r.deleted_at IS NULL AND r.deletion_started_at IS NULL
    LIMIT 1
  ) r
  CROSS JOIN LATERAL (
    SELECT a.id FROM public.actors a
    WHERE a.account_id = sqlc.arg(account_id)::text AND a.tenant_id = sqlc.arg(tenant_id)::text AND a.kind = 'human'
    LIMIT 1
  ) caller
  JOIN public.active_room_members membership
    ON membership.room_id = COALESCE(r.parent_room_id, r.id) AND membership.actor_id = caller.id
  LEFT JOIN LATERAL (
    SELECT pr.id FROM public.rooms pr
    WHERE r.parent_room_id IS NOT NULL AND pr.id = r.parent_room_id AND pr.tenant_id = r.tenant_id
      AND pr.parent_room_id IS NULL AND pr.deleted_at IS NULL AND pr.deletion_started_at IS NULL
      AND (pr.side_chat_kind <> 'btw' OR pr.owner_human_actor_id = caller.id)
    LIMIT 1
  ) parent_room ON true
  LEFT JOIN LATERAL (
    SELECT rms.room_id FROM public.room_member_states rms
    WHERE rms.room_id = membership.room_id AND rms.actor_id = caller.id
      AND rms.participation_epoch_id = membership.membership_epoch_id AND rms.left_at IS NOT NULL
    LIMIT 1
  ) departure ON true
  WHERE (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = caller.id)
    AND (r.parent_room_id IS NULL OR parent_room.id IS NOT NULL)
    AND departure.room_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM public.work_item_room_links work_room
      WHERE work_room.tenant_id = r.tenant_id AND work_room.room_id = membership.room_id AND work_room.link_type = 'work')
),
page_candidates AS (
  (SELECT m.id, m.tenant_id, m.room_id, m.author_actor_id, m.body, m.segments, m.message_kind,
          m.card_context_message_id, m.card_title, m.card_kind, m.created_at, m.reply_to_message_id,
          tr.caller_id, tr.access_room_id, tr.membership_epoch_id, tr.joined_at,
          tr.room_name, tr.direct_agent_actor_id, tr.parent_room_id, tr.root_message_id FROM target_room tr
   CROSS JOIN LATERAL (
     SELECT m.id, m.tenant_id, m.room_id, m.author_actor_id, m.body, m.segments, m.message_kind,
            m.card_context_message_id, m.card_title, m.card_kind, m.created_at, m.reply_to_message_id FROM public.messages m
     WHERE m.room_id = tr.room_id AND m.message_kind = 'conversation' AND m.card_context_message_id IS NULL
       AND strpos(lower(m.body), lower(sqlc.arg(query)::text)) > 0
       AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs withdrawn WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE))
       AND NOT EXISTS (
         SELECT 1 FROM caller_rejoin_floors crf
         WHERE crf.membership_epoch_id = tr.membership_epoch_id AND crf.room_id IN (tr.access_room_id, tr.room_id)
           AND CASE
             WHEN crf.room_id = tr.room_id AND crf.floor_room_seq > 0 AND m.room_seq IS NOT NULL THEN m.room_seq <= crf.floor_room_seq
             WHEN crf.room_id = tr.room_id AND crf.floor_room_seq > 0 AND m.room_seq IS NULL THEN NOT COALESCE((SELECT ev.room_seq > crf.floor_room_seq FROM public.room_events ev WHERE ev.tenant_id = tr.tenant_id AND ev.room_id = tr.room_id AND ev.event_type = 'message.created' AND ev.resource_id = m.id ORDER BY ev.room_seq ASC LIMIT 1), m.created_at >= crf.joined_at)
             ELSE NOT EXISTS (SELECT 1 FROM caller_rejoin_floors crf_r WHERE crf_r.membership_epoch_id = tr.membership_epoch_id AND crf_r.room_id = tr.room_id AND crf_r.floor_room_seq > 0) AND m.created_at < crf.joined_at
           END
       )
     ORDER BY m.created_at DESC, m.id DESC LIMIT sqlc.arg(page_limit)::int
   ) m
   WHERE sqlc.arg(room_id)::text <> '' AND sqlc.arg(cursor)::text = '')
  UNION ALL
  (SELECT m.id, m.tenant_id, m.room_id, m.author_actor_id, m.body, m.segments, m.message_kind,
          m.card_context_message_id, m.card_title, m.card_kind, m.created_at, m.reply_to_message_id,
          tr.caller_id, tr.access_room_id, tr.membership_epoch_id, tr.joined_at,
          tr.room_name, tr.direct_agent_actor_id, tr.parent_room_id, tr.root_message_id FROM target_room tr JOIN cursor_bound cb ON true
   CROSS JOIN LATERAL (
     SELECT m.id, m.tenant_id, m.room_id, m.author_actor_id, m.body, m.segments, m.message_kind,
            m.card_context_message_id, m.card_title, m.card_kind, m.created_at, m.reply_to_message_id FROM public.messages m
     WHERE m.room_id = tr.room_id AND (m.created_at, m.id) < (cb.created_at, cb.id)
       AND m.message_kind = 'conversation' AND m.card_context_message_id IS NULL
       AND strpos(lower(m.body), lower(sqlc.arg(query)::text)) > 0
       AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs withdrawn WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE))
       AND NOT EXISTS (
         SELECT 1 FROM caller_rejoin_floors crf
         WHERE crf.membership_epoch_id = tr.membership_epoch_id AND crf.room_id IN (tr.access_room_id, tr.room_id)
           AND CASE
             WHEN crf.room_id = tr.room_id AND crf.floor_room_seq > 0 AND m.room_seq IS NOT NULL THEN m.room_seq <= crf.floor_room_seq
             WHEN crf.room_id = tr.room_id AND crf.floor_room_seq > 0 AND m.room_seq IS NULL THEN NOT COALESCE((SELECT ev.room_seq > crf.floor_room_seq FROM public.room_events ev WHERE ev.tenant_id = tr.tenant_id AND ev.room_id = tr.room_id AND ev.event_type = 'message.created' AND ev.resource_id = m.id ORDER BY ev.room_seq ASC LIMIT 1), m.created_at >= crf.joined_at)
             ELSE NOT EXISTS (SELECT 1 FROM caller_rejoin_floors crf_r WHERE crf_r.membership_epoch_id = tr.membership_epoch_id AND crf_r.room_id = tr.room_id AND crf_r.floor_room_seq > 0) AND m.created_at < crf.joined_at
           END
       )
     ORDER BY m.created_at DESC, m.id DESC LIMIT sqlc.arg(page_limit)::int
   ) m
   WHERE sqlc.arg(room_id)::text <> '' AND sqlc.arg(cursor)::text <> '')
  UNION ALL
  (SELECT m.id, m.tenant_id, m.room_id, m.author_actor_id, m.body, m.segments, m.message_kind,
          m.card_context_message_id, m.card_title, m.card_kind, m.created_at, m.reply_to_message_id,
          caller.id AS caller_id, membership.room_id AS access_room_id, membership.membership_epoch_id, membership.joined_at,
          r.name AS room_name, r.direct_agent_actor_id, r.parent_room_id, r.root_message_id
   FROM public.messages m
   JOIN public.rooms r ON r.id = m.room_id
   JOIN public.actors caller ON caller.tenant_id = r.tenant_id AND caller.account_id = sqlc.arg(account_id)::text AND caller.kind = 'human'
   JOIN public.active_room_members membership ON membership.room_id = COALESCE(r.parent_room_id, r.id) AND membership.actor_id = caller.id
   LEFT JOIN public.rooms parent_room
    ON r.parent_room_id IS NOT NULL AND parent_room.id = r.parent_room_id AND parent_room.tenant_id = r.tenant_id
   AND parent_room.parent_room_id IS NULL AND parent_room.deleted_at IS NULL AND parent_room.deletion_started_at IS NULL
   LEFT JOIN public.room_member_states departure ON departure.room_id = membership.room_id AND departure.actor_id = caller.id
    AND departure.participation_epoch_id = membership.membership_epoch_id AND departure.left_at IS NOT NULL
   WHERE sqlc.arg(room_id)::text = '' AND sqlc.arg(cursor)::text = ''
     AND m.tenant_id = sqlc.arg(tenant_id)::text
     AND r.tenant_id = sqlc.arg(tenant_id)::text AND r.deleted_at IS NULL AND r.deletion_started_at IS NULL
     AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = caller.id)
     AND (r.parent_room_id IS NULL OR (parent_room.id IS NOT NULL AND (parent_room.side_chat_kind <> 'btw' OR parent_room.owner_human_actor_id = caller.id)))
     AND (departure.room_id IS NULL OR char_length(m.id) < 0)
     AND m.message_kind = 'conversation' AND m.card_context_message_id IS NULL
     AND strpos(lower(m.body), lower(sqlc.arg(query)::text)) > 0
     AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs withdrawn WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE))
     AND NOT EXISTS (
       SELECT 1 FROM caller_rejoin_floors crf
       WHERE crf.membership_epoch_id = membership.membership_epoch_id AND crf.room_id IN (membership.room_id, r.id)
         AND CASE
           WHEN crf.room_id = r.id AND crf.floor_room_seq > 0 AND m.room_seq IS NOT NULL THEN m.room_seq <= crf.floor_room_seq
           WHEN crf.room_id = r.id AND crf.floor_room_seq > 0 AND m.room_seq IS NULL THEN NOT COALESCE((SELECT ev.room_seq > crf.floor_room_seq FROM public.room_events ev WHERE ev.tenant_id = r.tenant_id AND ev.room_id = r.id AND ev.event_type = 'message.created' AND ev.resource_id = m.id ORDER BY ev.room_seq ASC LIMIT 1), m.created_at >= crf.joined_at)
           ELSE NOT EXISTS (SELECT 1 FROM caller_rejoin_floors crf_r WHERE crf_r.membership_epoch_id = membership.membership_epoch_id AND crf_r.room_id = r.id AND crf_r.floor_room_seq > 0) AND m.created_at < crf.joined_at
         END
     )
     AND CASE WHEN (departure.room_id IS NULL OR departure.room_id IS NOT NULL) AND EXISTS (
       SELECT 1 FROM public.work_item_room_links work_room
       WHERE work_room.tenant_id = r.tenant_id AND work_room.room_id = COALESCE(r.parent_room_id, r.id) AND work_room.link_type = 'work'
     ) THEN 'work' ELSE '' END <> 'work'
   ORDER BY m.created_at DESC, m.id DESC LIMIT sqlc.arg(page_limit)::int)
  UNION ALL
  (SELECT m.id, m.tenant_id, m.room_id, m.author_actor_id, m.body, m.segments, m.message_kind,
          m.card_context_message_id, m.card_title, m.card_kind, m.created_at, m.reply_to_message_id,
          caller.id AS caller_id, membership.room_id AS access_room_id, membership.membership_epoch_id, membership.joined_at,
          r.name AS room_name, r.direct_agent_actor_id, r.parent_room_id, r.root_message_id
   FROM public.messages m
   JOIN public.rooms r ON r.id = m.room_id
   JOIN public.actors caller ON caller.tenant_id = r.tenant_id AND caller.account_id = sqlc.arg(account_id)::text AND caller.kind = 'human'
   JOIN public.active_room_members membership ON membership.room_id = COALESCE(r.parent_room_id, r.id) AND membership.actor_id = caller.id
   LEFT JOIN public.rooms parent_room
    ON r.parent_room_id IS NOT NULL AND parent_room.id = r.parent_room_id AND parent_room.tenant_id = r.tenant_id
   AND parent_room.parent_room_id IS NULL AND parent_room.deleted_at IS NULL AND parent_room.deletion_started_at IS NULL
   LEFT JOIN public.room_member_states departure ON departure.room_id = membership.room_id AND departure.actor_id = caller.id
    AND departure.participation_epoch_id = membership.membership_epoch_id AND departure.left_at IS NOT NULL
   WHERE sqlc.arg(room_id)::text = '' AND sqlc.arg(cursor)::text <> ''
     AND EXISTS (SELECT 1 FROM cursor_bound)
     AND (m.created_at, m.id) < (SELECT cb.created_at, cb.id FROM cursor_bound cb)
     AND m.tenant_id = sqlc.arg(tenant_id)::text
     AND r.tenant_id = sqlc.arg(tenant_id)::text AND r.deleted_at IS NULL AND r.deletion_started_at IS NULL
     AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = caller.id)
     AND (r.parent_room_id IS NULL OR (parent_room.id IS NOT NULL AND (parent_room.side_chat_kind <> 'btw' OR parent_room.owner_human_actor_id = caller.id)))
     AND (departure.room_id IS NULL OR char_length(m.id) < 0)
     AND m.message_kind = 'conversation' AND m.card_context_message_id IS NULL
     AND strpos(lower(m.body), lower(sqlc.arg(query)::text)) > 0
     AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs withdrawn WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=m.id AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE))
     AND NOT EXISTS (
       SELECT 1 FROM caller_rejoin_floors crf
       WHERE crf.membership_epoch_id = membership.membership_epoch_id AND crf.room_id IN (membership.room_id, r.id)
         AND CASE
           WHEN crf.room_id = r.id AND crf.floor_room_seq > 0 AND m.room_seq IS NOT NULL THEN m.room_seq <= crf.floor_room_seq
           WHEN crf.room_id = r.id AND crf.floor_room_seq > 0 AND m.room_seq IS NULL THEN NOT COALESCE((SELECT ev.room_seq > crf.floor_room_seq FROM public.room_events ev WHERE ev.tenant_id = r.tenant_id AND ev.room_id = r.id AND ev.event_type = 'message.created' AND ev.resource_id = m.id ORDER BY ev.room_seq ASC LIMIT 1), m.created_at >= crf.joined_at)
           ELSE NOT EXISTS (SELECT 1 FROM caller_rejoin_floors crf_r WHERE crf_r.membership_epoch_id = membership.membership_epoch_id AND crf_r.room_id = r.id AND crf_r.floor_room_seq > 0) AND m.created_at < crf.joined_at
         END
     )
     AND CASE WHEN (departure.room_id IS NULL OR departure.room_id IS NOT NULL) AND EXISTS (
       SELECT 1 FROM public.work_item_room_links work_room
       WHERE work_room.tenant_id = r.tenant_id AND work_room.room_id = COALESCE(r.parent_room_id, r.id) AND work_room.link_type = 'work'
     ) THEN 'work' ELSE '' END <> 'work'
   ORDER BY m.created_at DESC, m.id DESC LIMIT sqlc.arg(page_limit)::int)
),
page AS (
  SELECT id, tenant_id, room_id, author_actor_id, body, segments, message_kind,
         card_context_message_id, card_title, card_kind, created_at, reply_to_message_id,
         caller_id, access_room_id, membership_epoch_id, joined_at,
         room_name, direct_agent_actor_id, parent_room_id, root_message_id FROM page_candidates
  WHERE NOT EXISTS (
    SELECT 1 FROM public.enterprise_memberships em
    WHERE em.tenant_id = sqlc.arg(tenant_id)::text
      AND em.status IN ('suspended', 'offboarded')
      AND (em.actor_id = page_candidates.caller_id OR em.account_id = sqlc.arg(account_id)::text)
  )
)
SELECT page.id, page.tenant_id, page.room_id, page.author_actor_id, page.body, page.segments, page.message_kind,
       page.card_context_message_id, page.card_title, page.card_kind, page.created_at,
       page.reply_to_message_id,
       author.kind AS author_kind, author.display_name AS author_display_name,
       author.account_id AS author_account_id, author.handle AS author_handle,
       author.created_at AS author_created_at,
       page.room_name AS room_name,
       (page.direct_agent_actor_id IS NOT NULL)::boolean AS is_direct,
       coalesce(direct_peer.display_name,'')::text AS direct_peer_display_name,
       (page.parent_room_id IS NOT NULL)::boolean AS is_thread,
       coalesce(page.parent_room_id,'')::text AS parent_room_id,
       coalesce(page.root_message_id,'')::text AS root_message_id,
       ARRAY(SELECT DISTINCT reference->>'document_id' FROM agent_history_messages history
        CROSS JOIN LATERAL jsonb_array_elements(history.resource_references) reference
        WHERE history.message_id=page.id AND history.tenant_id=page.tenant_id
        ORDER BY reference->>'document_id')::text[] AS document_ids,
       coalesce((SELECT capture.quick_notes FROM jsonb_array_elements(page.segments) segment
        JOIN public.capture_sessions capture ON capture.id=segment->>'capture_id' AND capture.tenant_id=page.tenant_id
         AND capture.room_id=page.room_id AND capture.hidden_at IS NULL
        WHERE segment->>'type'='meeting_notes' AND capture.quick_notes_state='ready'
          AND NOT EXISTS (SELECT 1 FROM public.hidden_meetings hm WHERE hm.tenant_id=capture.tenant_id AND hm.owner_actor_id=page.caller_id AND hm.capture_session_id=capture.id)
          AND NOT EXISTS (
            SELECT 1 FROM caller_rejoin_floors crf
            WHERE crf.membership_epoch_id = page.membership_epoch_id AND crf.room_id IN (page.access_room_id, page.room_id)
              AND CASE
                WHEN crf.room_id = page.room_id AND crf.floor_room_seq > 0 THEN NOT COALESCE((SELECT cap_ev.room_seq > crf.floor_room_seq FROM public.room_events cap_ev WHERE cap_ev.room_id = capture.room_id AND cap_ev.tenant_id = capture.tenant_id AND cap_ev.event_type = 'capture.session.changed' AND cap_ev.payload ->> 'status' = 'starting' AND cap_ev.resource_id = capture.id ORDER BY cap_ev.room_seq ASC LIMIT 1), capture.created_at >= crf.joined_at)
                ELSE NOT EXISTS (SELECT 1 FROM caller_rejoin_floors crf_r WHERE crf_r.membership_epoch_id = page.membership_epoch_id AND crf_r.room_id = page.room_id AND crf_r.floor_room_seq > 0) AND capture.created_at < crf.joined_at
              END
          )
        LIMIT 1),'null'::jsonb)::jsonb AS meeting_summary
FROM page
CROSS JOIN LATERAL (SELECT * FROM public.actors author WHERE author.id = page.author_actor_id AND author.tenant_id = page.tenant_id LIMIT 1) author
LEFT JOIN LATERAL (SELECT * FROM public.actors direct_peer WHERE direct_peer.id = page.direct_agent_actor_id AND direct_peer.tenant_id = page.tenant_id LIMIT 1) direct_peer ON true
ORDER BY page.created_at DESC, page.id DESC;

-- name: RenewVoiceLiveLease :execrows
UPDATE voice_sessions SET live_lease_until=clock_timestamp()+interval '45 seconds'
WHERE id=sqlc.arg(voice_session_id)::text AND purpose='chat_live'
 AND status IN ('provisioning','connected','reconnecting') AND live_lease_until>clock_timestamp();

-- name: VoiceLiveOwnsContext :one
SELECT voice_live_owns_context(sqlc.arg(context_key)::text)::boolean;

-- name: GetVoiceLiveHandoverForContext :one
-- Materialize agent Room membership, blocked handover receipts, and candidate
-- Rooms once. When candidate_rooms is small relative to voice_sessions pages,
-- probe voice_sessions_room_created_idx per Room via LATERAL LIMIT 1; when
-- candidate_rooms is wide or voice_sessions is small, scan voice_sessions once
-- with a Hash Semi Join so planner selectivity changes on
-- agent_execution_contexts never trigger thousands of repeated index probes.
WITH target_context AS MATERIALIZED (
  SELECT context.context_key,
         context.tenant_id,
         context.agent_actor_id,
         context.room_id
  FROM agent_execution_contexts context
  WHERE context.context_key = sqlc.arg(context_key)::text
    AND context.context_kind = 'meta'
),
agent_rooms AS MATERIALIZED (
  SELECT member.room_id
  FROM target_context context
  JOIN active_room_members member
    ON member.actor_id = context.agent_actor_id
),
blocked_receipts AS MATERIALIZED (
  SELECT DISTINCT receipt.voice_session_id
  FROM target_context context
  JOIN agent_live_handover_receipts receipt
    ON receipt.context_key = context.context_key
  JOIN agent_runtime_inputs input
    ON input.context_key = receipt.context_key
   AND input.input_id = receipt.input_id
  WHERE input.status = 'steering'
     OR EXISTS (
       SELECT 1
       FROM agent_local_run_inputs link
       JOIN agent_local_runs run
         ON run.run_id = link.run_id
       WHERE link.context_key = receipt.context_key
         AND link.input_id = receipt.input_id
         AND run.status IN ('queued', 'running', 'succeeded')
     )
),
candidate_rooms AS MATERIALIZED (
  SELECT context.context_key,
         context.tenant_id,
         context.agent_actor_id,
         context.room_id AS candidate_room_id,
         NULL::text[] AS allowed_owner_ids
  FROM target_context context
  JOIN agent_rooms member
    ON member.room_id = context.room_id
  UNION ALL
  SELECT context.context_key,
         context.tenant_id,
         context.agent_actor_id,
         task.room_id AS candidate_room_id,
         array_agg(DISTINCT task.owner_actor_id)::text[] AS allowed_owner_ids
  FROM target_context context
  JOIN voice_live_tasks task
    ON task.home_room_id = context.room_id
   AND task.room_id <> context.room_id
  JOIN agent_rooms member
    ON member.room_id = task.room_id
  GROUP BY context.context_key, context.tenant_id, context.agent_actor_id, task.room_id
),
scan_mode AS MATERIALIZED (
  SELECT (count(*) > 0) AS has_candidates,
         (count(*) * 4 < (pg_catalog.pg_relation_size('voice_sessions'::regclass) / 8192)) AS use_per_room
  FROM candidate_rooms
),
candidates AS (
  (
    SELECT hit.id, hit.room_id, hit.created_by_actor_id, hit.live_agent_actor_id, hit.created_at
    FROM candidate_rooms room_scope
    CROSS JOIN LATERAL (
      SELECT voice.id, voice.room_id, voice.created_by_actor_id, voice.live_agent_actor_id, voice.created_at
      FROM voice_sessions voice
      WHERE voice.room_id = room_scope.candidate_room_id
        AND voice.tenant_id = room_scope.tenant_id
        AND voice.live_agent_actor_id = room_scope.agent_actor_id
        AND voice.purpose = 'chat_live'
        AND (voice.status IN ('closing', 'closed') OR voice.live_lease_until <= now())
        AND (room_scope.allowed_owner_ids IS NULL OR voice.created_by_actor_id = ANY(room_scope.allowed_owner_ids))
        AND NOT EXISTS (
          SELECT 1 FROM blocked_receipts br WHERE br.voice_session_id = voice.id
        )
      ORDER BY voice.created_at DESC, voice.id DESC
      LIMIT 1
    ) hit
    WHERE (SELECT has_candidates AND use_per_room FROM scan_mode)
    ORDER BY hit.created_at DESC, hit.id DESC
    LIMIT 1
  )
  UNION ALL
  (
    SELECT voice.id, voice.room_id, voice.created_by_actor_id, voice.live_agent_actor_id, voice.created_at
    FROM target_context tc
    JOIN voice_sessions voice
      ON voice.tenant_id = tc.tenant_id
     AND voice.live_agent_actor_id = tc.agent_actor_id
    WHERE (SELECT has_candidates AND NOT use_per_room FROM scan_mode)
      AND voice.purpose = 'chat_live'
      AND (voice.status IN ('closing', 'closed') OR voice.live_lease_until <= now())
      AND EXISTS (
        SELECT 1
        FROM candidate_rooms room_scope
        WHERE room_scope.candidate_room_id = (voice.room_id || '')
          AND (room_scope.allowed_owner_ids IS NULL OR voice.created_by_actor_id = ANY(room_scope.allowed_owner_ids))
      )
      AND NOT EXISTS (
        SELECT 1 FROM blocked_receipts br WHERE br.voice_session_id = voice.id
      )
    ORDER BY voice.created_at DESC, voice.id DESC
    LIMIT 1
  )
)
SELECT id, room_id, created_by_actor_id, live_agent_actor_id
FROM candidates
ORDER BY created_at DESC, id DESC
LIMIT 1;

-- name: RecordVoiceLiveHandoverReceipt :exec
INSERT INTO agent_live_handover_receipts(context_key,voice_session_id,input_id)
VALUES(sqlc.arg(context_key)::text,sqlc.arg(voice_session_id)::text,sqlc.arg(input_id)::text)
ON CONFLICT(context_key,voice_session_id) DO UPDATE SET input_id=excluded.input_id,created_at=clock_timestamp();

-- name: ListVoiceLiveSessionMessages :many
-- Lists conversation messages recorded in this live VoiceSession only, so a
-- new call starts with empty history and a mid-call reconnect restores only
-- turns from this call instead of replaying pre-call Room chat.
WITH session_messages AS (
  SELECT turn.human_message_id AS message_id
  FROM voice_live_turns turn
  WHERE turn.voice_session_id=sqlc.arg(voice_session_id)::text
  UNION
  SELECT reply.message_id AS message_id
  FROM voice_live_replies reply
  WHERE reply.voice_session_id=sqlc.arg(voice_session_id)::text
)
SELECT message.id,message.author_actor_id,author.display_name AS author,author.kind AS author_kind,message.created_at,
 left(message.body,1500)::text AS body,(char_length(message.body)>1500)::boolean AS truncated,
 ARRAY(SELECT DISTINCT reference->>'document_id' FROM agent_history_messages history
  CROSS JOIN LATERAL jsonb_array_elements(history.resource_references) reference
  WHERE history.message_id=message.id AND history.tenant_id=message.tenant_id
  ORDER BY reference->>'document_id')::text[] AS document_ids,
 coalesce((SELECT capture.quick_notes FROM jsonb_array_elements(message.segments) segment
  JOIN capture_sessions capture ON capture.id=segment->>'capture_id' AND capture.tenant_id=message.tenant_id
  WHERE segment->>'type'='meeting_notes' AND capture.quick_notes_state='ready' LIMIT 1),'null'::jsonb)::jsonb AS meeting_summary
FROM session_messages
JOIN messages message ON message.id=session_messages.message_id
JOIN actors author ON author.id=message.author_actor_id
WHERE message.room_id=sqlc.arg(room_id)::text AND message.message_kind='conversation'
  AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs withdrawn WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=message.id AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE))
ORDER BY message.created_at DESC,message.id DESC LIMIT 20;

-- name: ListVoiceLiveHandoverMessages :many
SELECT message.id,message.author_actor_id,author.display_name AS author,author.kind AS author_kind,message.created_at,
 left(message.body,1500)::text AS body,(char_length(message.body)>1500)::boolean AS truncated,
 ARRAY(SELECT DISTINCT reference->>'document_id' FROM agent_history_messages history
  CROSS JOIN LATERAL jsonb_array_elements(history.resource_references) reference
  WHERE history.message_id=message.id AND history.tenant_id=message.tenant_id
  ORDER BY reference->>'document_id')::text[] AS document_ids,
 -- A recording's meeting summary is a card whose text lives on its Capture;
 -- the live voice reads it here instead of only the card's label.
 coalesce((SELECT capture.quick_notes FROM jsonb_array_elements(message.segments) segment
  JOIN capture_sessions capture ON capture.id=segment->>'capture_id' AND capture.tenant_id=message.tenant_id
  WHERE segment->>'type'='meeting_notes' AND capture.quick_notes_state='ready' LIMIT 1),'null'::jsonb)::jsonb AS meeting_summary
FROM messages message JOIN actors author ON author.id=message.author_actor_id
WHERE message.room_id=sqlc.arg(room_id)::text AND message.message_kind='conversation'
  AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs withdrawn WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=message.id AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE))
ORDER BY message.created_at DESC,message.id DESC LIMIT 20;

-- name: ListVoiceLiveHandoverTasks :many
-- The call's Tasks the Meta keeps coordinating. Their reports are the live
-- voice's to tell, so the Meta is not handed them.
SELECT task.work_item_id,task.ordinal,task.goal,task.home_room_id,
 coalesce(item.task_execution_status,'')::text AS state
FROM voice_live_tasks task JOIN work_items item ON item.id=task.work_item_id
WHERE task.room_id=sqlc.arg(room_id)::text AND task.owner_actor_id=sqlc.arg(owner_actor_id)::text
 AND task.canceled_at IS NULL AND item.archived_at IS NULL
ORDER BY task.ordinal DESC LIMIT 20;

-- name: AttachVoiceLiveHandoverToInput :exec
UPDATE agent_runtime_inputs SET payload=sqlc.arg(payload)::jsonb,payload_hash=sqlc.arg(payload_hash)::bytea,updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text AND input_id=sqlc.arg(input_id)::text;

-- name: VoiceLiveForegroundSwitching :one
-- A running Meta Run of a Context the live voice owns means the previous
-- foreground is still stopping.
SELECT EXISTS(
  SELECT 1 FROM agent_local_runs run
  JOIN agent_execution_contexts context ON context.context_key=run.context_key
  WHERE run.status='running' AND context.context_kind='meta'
    AND context.agent_actor_id=sqlc.arg(agent_actor_id)::text AND context.tenant_id=sqlc.arg(tenant_id)::text
    AND voice_live_owns_context(context.context_key)
)::boolean;

-- name: LockVoiceLiveSessionCurrent :one
-- Locks the VoiceSession so close and lease loss serialize against a
-- publication, and reports whether it still holds the live lease.
SELECT (status IN ('provisioning','connected','reconnecting') AND live_lease_until>clock_timestamp())::boolean
FROM voice_sessions WHERE id=sqlc.arg(id)::text FOR UPDATE;

-- name: VoiceLiveTaskCoordinatedBy :one
SELECT EXISTS(
  SELECT 1 FROM task_meta_callbacks callback
  JOIN work_items item ON item.id=callback.task_id AND item.task_execution_generation=callback.generation
  WHERE callback.task_id=sqlc.arg(task_id)::text AND callback.tenant_id=sqlc.arg(tenant_id)::text
    AND callback.coordinator_actor_id=sqlc.arg(coordinator_actor_id)::text AND item.archived_at IS NULL
)::boolean;

-- name: GetVoiceLiveTaskLatestReport :one
-- The report the Task's coordinator got when its latest turn ended.
SELECT message.id FROM task_meta_callback_messages message
JOIN work_items item ON item.id=message.task_id AND item.task_execution_generation=message.generation
JOIN task_meta_callbacks callback ON callback.task_id=message.task_id AND callback.generation=message.generation
WHERE message.task_id=sqlc.arg(task_id)::text
  AND callback.coordinator_actor_id=sqlc.arg(coordinator_actor_id)::text AND callback.tenant_id=sqlc.arg(tenant_id)::text
ORDER BY message.meta_seq DESC LIMIT 1;

-- name: CreateVoiceLiveReportDelivery :exec
-- A report is delivered once; a later card with the same files keeps the first.
INSERT INTO voice_live_report_deliveries(report_id,voice_session_id,message_id)
VALUES(sqlc.arg(report_id)::text,sqlc.arg(voice_session_id)::text,sqlc.arg(message_id)::text)
ON CONFLICT (report_id) DO NOTHING;

-- name: ListVoiceLiveRecentToolCalls :many
-- This call's latest tool calls, newest first, for the Documents they named.
SELECT name, arguments, output FROM voice_live_tool_calls
WHERE voice_session_id=sqlc.arg(voice_session_id)::text
ORDER BY created_at DESC LIMIT 200;

-- name: ListVoiceLiveDocumentTitles :many
SELECT id::text AS document_id, title FROM documents
WHERE id=ANY(sqlc.arg(document_ids)::text[]) AND tenant_id=sqlc.arg(tenant_id)::text AND status='active';

-- name: GetVoiceLiveDocumentTitle :one
-- The title a file the live voice sends is named after; its download
-- already checked the Agent reads it.
SELECT title FROM documents WHERE id=sqlc.arg(document_id)::text AND tenant_id=sqlc.arg(tenant_id)::text;

-- name: SnapshotVoiceLiveCanvasRevision :one
SELECT snapshot_document_body(body.document_id)::text FROM document_bodies body
JOIN documents document ON document.id=body.document_id
WHERE body.document_id=sqlc.arg(document_id)::text AND document.tenant_id=sqlc.arg(tenant_id)::text;

-- name: GetVoiceLiveDocumentBodyState :one
-- The persisted sequence and full-state fingerprint a comment anchor attaches against.
SELECT body.seq, encode(sha256(body.state),'hex')::text AS fingerprint
FROM document_bodies body
JOIN documents document ON document.id=body.document_id
WHERE body.document_id=sqlc.arg(document_id)::text AND document.tenant_id=sqlc.arg(tenant_id)::text;

-- name: GetVoiceLiveSlackUser :one
-- The Slack user a connection was identified as, so the live voice need not
-- ask Slack who the user is on every call.
SELECT coalesce(remote_user_id,'')::text FROM external_connections
WHERE id=sqlc.arg(connection_id)::text AND provider='slack';

-- name: IsVoiceLiveTaskWorkRoom :one
-- A Task's own working Room: its results go back to the Room it came from,
-- so the live voice neither offers nor opens it unasked.
SELECT EXISTS(
  SELECT 1 FROM work_item_room_links
  WHERE room_id=sqlc.arg(room_id)::text AND link_type='work'
);

-- name: SearchVoiceLiveMeetings :many
-- A recording is available before the nightly knowledge index. Enforces active
-- root-room depth confinement, non-departed membership, enterprise suspension
-- exclusion, and rejoin epoch floors (strictly bound to capture starting events).
SELECT c.id AS capture_id, r.name AS room, c.created_at AS started_at,
       coalesce(media.duration_ms,c.transcript_end_offset_ms-c.transcript_start_offset_ms,0)::bigint AS duration_ms,
       coalesce(c.quick_notes_state,'unavailable')::text AS notes_state,
       c.quick_notes, coalesce(summary.document_id,'')::text AS wiki_summary_document_id,
       coalesce(c.transcript_document_id,'')::text AS transcript_document_id
FROM public.capture_sessions c
LEFT JOIN public.capture_media_outputs media ON media.capture_session_id=c.id AND media.purpose='final'
JOIN public.rooms r
  ON r.id=c.room_id
 AND r.tenant_id=c.tenant_id
 AND r.deleted_at IS NULL
 AND r.deletion_started_at IS NULL
JOIN public.rooms access_room
  ON access_room.id=COALESCE(r.parent_room_id, r.id)
 AND access_room.tenant_id=r.tenant_id
 AND access_room.parent_room_id IS NULL
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
JOIN public.actors caller
  ON caller.id=sqlc.arg(human_actor_id)::text
 AND caller.tenant_id=c.tenant_id
 AND caller.kind='human'
JOIN public.room_members member
  ON member.tenant_id=c.tenant_id
 AND member.room_id=access_room.id
 AND member.actor_id=caller.id
LEFT JOIN public.room_membership_event_floors parent_floor
  ON parent_floor.membership_epoch_id=member.membership_epoch_id
 AND parent_floor.room_id=access_room.id
LEFT JOIN public.room_membership_event_floors room_floor
  ON room_floor.membership_epoch_id=member.membership_epoch_id
 AND room_floor.room_id=r.id
LEFT JOIN LATERAL (
  SELECT page.document_id,body.search_text FROM public.personal_wikis wiki
  JOIN public.document_wiki_pages page ON page.wiki_id=wiki.id AND page.tenant_id=wiki.tenant_id
  JOIN public.document_context_bindings binding ON binding.document_id=page.document_id AND binding.wiki_id=wiki.id
    AND binding.tenant_id=wiki.tenant_id AND binding.binding_kind='wiki_page' AND binding.status='active'
  JOIN public.documents doc ON doc.id=page.document_id AND doc.tenant_id=wiki.tenant_id AND doc.status='active'
  JOIN public.document_texts body ON body.document_id=doc.id AND body.source_id=doc.current_version_id
    AND body.status='ready' AND body.search_text<>''
  WHERE wiki.tenant_id=c.tenant_id AND wiki.owner_actor_id=caller.id
    AND wiki.deleted_at IS NULL AND wiki.current_revision_id IS NOT NULL
    AND page.page_key='sessions/'||split_part(page.page_key,'/',2)||'/'||c.id||'.md'
  ORDER BY doc.updated_at DESC,page.document_id LIMIT 1
) summary ON true
WHERE c.tenant_id=sqlc.arg(tenant_id)::text
  AND c.room_id=sqlc.arg(room_id)::text
  AND c.hidden_at IS NULL AND c.status='finalized'
  AND (r.side_chat_kind <> 'btw' OR r.owner_human_actor_id = caller.id)
  AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = caller.id)
  AND NOT EXISTS (
      SELECT 1
      FROM public.enterprise_memberships em
      WHERE em.tenant_id = caller.tenant_id
        AND em.status IN ('suspended', 'offboarded')
        AND (
            em.actor_id = caller.id
            OR (caller.account_id IS NOT NULL AND em.account_id = caller.account_id)
        )
  )
  AND NOT EXISTS (
      SELECT 1
      FROM public.hidden_meetings hidden
      WHERE hidden.tenant_id = c.tenant_id
        AND hidden.owner_actor_id = caller.id
        AND hidden.capture_session_id = c.id
  )
  AND NOT EXISTS (
      SELECT 1
      FROM public.room_member_states departed
      WHERE departed.room_id = member.room_id
        AND departed.actor_id = member.actor_id
        AND departed.participation_epoch_id = member.membership_epoch_id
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
              WHERE prior_departure.room_id = member.room_id
                AND prior_departure.actor_id = member.actor_id
                AND prior_departure.left_at IS NOT NULL
                AND prior_departure.participation_epoch_id IS DISTINCT FROM member.membership_epoch_id
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.room_events prior_removed
              WHERE prior_removed.room_id = member.room_id
                AND prior_removed.tenant_id = member.tenant_id
                AND prior_removed.event_type = 'room.member.removed'
                AND prior_removed.resource_id = member.actor_id
                AND prior_removed.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.room_events prior_left
              WHERE prior_left.room_id = member.room_id
                AND prior_left.tenant_id = member.tenant_id
                AND prior_left.event_type = 'room.participation.changed'
                AND prior_left.resource_id = member.actor_id
                AND prior_left.payload ->> 'status' = 'left'
                AND prior_left.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.room_events prior_added
              WHERE prior_added.room_id = member.room_id
                AND prior_added.tenant_id = member.tenant_id
                AND prior_added.event_type = 'room.member.added'
                AND prior_added.resource_id = member.actor_id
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
                          WHERE cap_ev.room_id = c.room_id
                            AND cap_ev.tenant_id = c.tenant_id
                            AND cap_ev.event_type = 'capture.session.changed'
                            AND cap_ev.payload ->> 'status' = 'starting'
                            AND cap_ev.resource_id = c.id
                          ORDER BY cap_ev.room_seq ASC
                          LIMIT 1
                      ),
                      c.created_at >= GREATEST(
                          member.joined_at,
                          COALESCE(parent_floor.updated_at, member.joined_at),
                          COALESCE(room_floor.updated_at, member.joined_at),
                          COALESCE(
                              (
                                  SELECT MAX(rejoin_ev.occurred_at)
                                  FROM public.room_events rejoin_ev
                                  WHERE rejoin_ev.room_id = member.room_id
                                    AND rejoin_ev.tenant_id = member.tenant_id
                                    AND rejoin_ev.resource_id = member.actor_id
                                    AND rejoin_ev.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
                                    AND rejoin_ev.event_type = ANY (ARRAY['room.member.removed'::text, 'room.participation.changed'::text, 'room.member.added'::text])
                                    AND (
                                        rejoin_ev.event_type <> 'room.participation.changed'::text
                                        OR rejoin_ev.payload ->> 'status' IN ('left', 'joined')
                                    )
                              ),
                              member.joined_at
                          )
                      )
                  )
              ELSE
                  c.created_at >= GREATEST(
                      member.joined_at,
                      COALESCE(parent_floor.updated_at, member.joined_at),
                      COALESCE(room_floor.updated_at, member.joined_at),
                      COALESCE(
                          (
                              SELECT MAX(rejoin_ev.occurred_at)
                              FROM public.room_events rejoin_ev
                              WHERE rejoin_ev.room_id = member.room_id
                                AND rejoin_ev.tenant_id = member.tenant_id
                                AND rejoin_ev.resource_id = member.actor_id
                                AND rejoin_ev.room_seq <= coalesce(parent_floor.floor_room_seq, 0)
                                AND rejoin_ev.event_type = ANY (ARRAY['room.member.removed'::text, 'room.participation.changed'::text, 'room.member.added'::text])
                                AND (
                                    rejoin_ev.event_type <> 'room.participation.changed'::text
                                    OR rejoin_ev.payload ->> 'status' IN ('left', 'joined')
                                )
                          ),
                          member.joined_at
                      )
                  )
          END
      )
  )
  AND (c.created_by_actor_id=member.actor_id OR EXISTS (
    SELECT 1 FROM public.messages m WHERE m.room_id=c.room_id AND m.tenant_id=c.tenant_id
      AND m.message_kind='conversation' AND m.segments @> jsonb_build_array(jsonb_build_object('type','meeting_notes','capture_id',c.id))))
  AND (sqlc.narg(since)::timestamptz IS NULL OR c.created_at>=sqlc.narg(since))
  AND (sqlc.narg(before_time)::timestamptz IS NULL OR c.created_at<sqlc.narg(before_time))
  AND (sqlc.arg(topic)::text='' OR strpos(lower(c.quick_notes::text),lower(sqlc.arg(topic)))>0
    OR strpos(lower(summary.search_text),lower(sqlc.arg(topic)))>0)
ORDER BY c.created_at DESC,c.id DESC LIMIT 8;
