package integration_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	sdiffTenantID      = "tenant_sdiff_main"
	sdiffOtherTenantID = "tenant_sdiff_other"
	sdiffOwnerAcctID   = "acct_sdiff_owner"
	sdiffPeerAcctID    = "acct_sdiff_peer"
	sdiffOtherAcctID   = "acct_sdiff_other"
)

// baselineSidebarSQL preserves the exact pre-optimization SQL statements so
// differential tests assert row-for-row, field-for-field semantic parity
// against the live sqlc-generated queries on the same database state.
var baselineSidebarSQL = map[string]string{
	"ListSideChatsForDirectRoom": `
SELECT sc.id, sc.tenant_id, sc.side_chat_of_room_id::text AS side_chat_of_room_id,
       sc.side_chat_kind, sc.memory_excluded, sc.mute_notifications,
       sc.name AS title,
       coalesce(sc.forked_from_message_id, '')::text AS forked_from_message_id,
       coalesce((
         SELECT link.work_item_id
         FROM work_item_room_links link
         WHERE link.tenant_id = sc.tenant_id
           AND link.room_id = sc.id
         ORDER BY (link.link_type = 'work') DESC, link.created_at ASC
         LIMIT 1
       ), '')::text AS bound_work_item_id,
       sc.quick_ask_ephemeral,
       coalesce(sc.reasoning_effort_override, '')::text AS reasoning_effort_override,
       CASE
         WHEN sc_creator.kind = 'agent' THEN 'agent_spawned'
         WHEN sc_creator.kind = 'human' THEN 'user_initiated'
         ELSE 'unknown'
       END::text AS subsession_origin,
       sc.created_at, sc.updated_at, sc.archived_at,
       (
         EXISTS (
           SELECT 1
           FROM agent_local_runs run
           JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
           JOIN active_room_members agent_member
             ON agent_member.room_id = ctx.room_id
            AND agent_member.actor_id = ctx.agent_actor_id
            AND agent_member.membership_epoch_id = ctx.membership_epoch_id
           LEFT JOIN agent_registrations registration
             ON registration.actor_id = ctx.agent_actor_id
            AND registration.tenant_id = ctx.tenant_id
           LEFT JOIN local_computers computer
             ON computer.computer_id = registration.computer_id
            AND computer.removed_at IS NULL
           WHERE ctx.context_kind = 'meta'
             AND ctx.room_id = sc.id
             AND ctx.tenant_id = sc.tenant_id
             AND run.status_room_id IS NOT NULL
             AND NOT agent_local_run_replied(run.run_id)
             AND (
               run.status = 'running'
               OR (
                 run.status = 'queued'
                 AND (
                   coalesce(registration.computer_id, '') = ''
                   OR computer.status = 'online'
                 )
               )
             )
         )
       )::boolean AS is_running,
       CASE
         WHEN sc.mute_notifications THEN 0::bigint
         ELSE (
           SELECT count(*)
           FROM room_events message_event
           JOIN messages unread_message
             ON unread_message.id = message_event.resource_id
            AND unread_message.room_id = message_event.room_id
           WHERE message_event.room_id = sc.id
             AND message_event.event_type = 'message.created'
             AND unread_message.message_kind = 'conversation'
             AND message_event.room_seq > coalesce(state.read_through_room_seq, 0)
             AND message_event.actor_id <> caller.id
         )::bigint
       END AS unread_message_count,
       (latest.message_id IS NOT NULL)::boolean AS latest_message_present,
       coalesce(latest.message_id, '')::text AS latest_message_id,
       coalesce(latest.message_room_seq, 0)::bigint AS latest_message_room_seq,
       coalesce(latest.raw_message, '')::text AS latest_message_raw_message,
       latest.message_created_at AS latest_message_created_at,
       coalesce(latest.author_id, '')::text AS latest_message_author_id,
       coalesce(latest.author_kind, '')::text AS latest_message_author_kind,
       coalesce(latest.author_display_name, '')::text AS latest_message_author_display_name
FROM rooms sc
LEFT JOIN actors sc_creator
  ON sc_creator.id = sc.created_by_actor_id
 AND sc_creator.tenant_id = sc.tenant_id
JOIN rooms parent
  ON parent.id = sc.side_chat_of_room_id
 AND parent.tenant_id = sc.tenant_id
 AND parent.deleted_at IS NULL
JOIN actors caller
  ON caller.tenant_id = parent.tenant_id
 AND caller.account_id = $1::text
 AND caller.kind = 'human'
JOIN active_room_members parent_membership
  ON parent_membership.room_id = parent.id
 AND parent_membership.actor_id = caller.id
JOIN active_room_members membership
  ON membership.room_id = sc.id
 AND membership.actor_id = caller.id
LEFT JOIN room_member_states state
  ON state.room_id = sc.id
 AND state.actor_id = caller.id
LEFT JOIN LATERAL (
    SELECT message.id AS message_id, event.room_seq AS message_room_seq,
           message.body AS raw_message, message.created_at AS message_created_at,
           author.id AS author_id, author.kind AS author_kind, author.display_name AS author_display_name
    FROM room_events event
    JOIN messages message ON message.id = event.resource_id AND message.room_id = event.room_id
    JOIN actors author ON author.id = message.author_actor_id AND author.tenant_id = message.tenant_id
    WHERE event.room_id = sc.id
      AND event.event_type = 'message.created'
      AND message.message_kind = 'conversation'
      AND message.card_context_message_id IS NULL
    ORDER BY event.room_seq DESC
    LIMIT 1
) latest ON true
WHERE sc.side_chat_of_room_id = $2::text
  AND sc.deleted_at IS NULL
  AND sc.deletion_started_at IS NULL
  AND (
    (sc.side_chat_kind = 'btw' AND sc.owner_human_actor_id = caller.id)
    OR (
      sc.side_chat_kind <> 'btw'
      AND (parent.direct_human_actor_id IS NULL OR parent.direct_human_actor_id = caller.id)
    )
  )
  AND ($3::text = '' OR sc.side_chat_kind = $3::text)
  AND ($4::boolean OR sc.archived_at IS NULL)
  AND (
    ($5::text = 'exclude' AND NOT sc.quick_ask_ephemeral)
    OR ($5::text = 'only' AND sc.quick_ask_ephemeral)
    OR $5::text = 'include'
  )
ORDER BY (sc.archived_at IS NULL) DESC,
         COALESCE(latest.message_created_at, sc.updated_at) DESC,
         sc.id DESC`,

	"ListSideChatsForTenantAccount": `
SELECT sc.id, sc.tenant_id, sc.side_chat_of_room_id::text AS side_chat_of_room_id,
       sc.side_chat_kind, sc.memory_excluded, sc.mute_notifications,
       sc.name AS title,
       coalesce(sc.forked_from_message_id, '')::text AS forked_from_message_id,
       coalesce((
         SELECT link.work_item_id
         FROM work_item_room_links link
         WHERE link.tenant_id = sc.tenant_id
           AND link.room_id = sc.id
         ORDER BY (link.link_type = 'work') DESC, link.created_at ASC
         LIMIT 1
       ), '')::text AS bound_work_item_id,
       sc.quick_ask_ephemeral,
       coalesce(sc.reasoning_effort_override, '')::text AS reasoning_effort_override,
       CASE
         WHEN sc_creator.kind = 'agent' THEN 'agent_spawned'
         WHEN sc_creator.kind = 'human' THEN 'user_initiated'
         ELSE 'unknown'
       END::text AS subsession_origin,
       sc.created_at, sc.updated_at, sc.archived_at,
       (
         EXISTS (
           SELECT 1
           FROM agent_local_runs run
           JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
           JOIN active_room_members agent_member
             ON agent_member.room_id = ctx.room_id
            AND agent_member.actor_id = ctx.agent_actor_id
            AND agent_member.membership_epoch_id = ctx.membership_epoch_id
           LEFT JOIN agent_registrations registration
             ON registration.actor_id = ctx.agent_actor_id
            AND registration.tenant_id = ctx.tenant_id
           LEFT JOIN local_computers computer
             ON computer.computer_id = registration.computer_id
            AND computer.removed_at IS NULL
           WHERE ctx.context_kind = 'meta'
             AND ctx.room_id = sc.id
             AND ctx.tenant_id = sc.tenant_id
             AND run.status_room_id IS NOT NULL
             AND NOT agent_local_run_replied(run.run_id)
             AND (
               run.status = 'running'
               OR (
                 run.status = 'queued'
                 AND (
                   coalesce(registration.computer_id, '') = ''
                   OR computer.status = 'online'
                 )
               )
             )
         )
       )::boolean AS is_running,
       (
         SELECT count(*)
         FROM room_events message_event
         JOIN messages unread_message
           ON unread_message.id = message_event.resource_id
          AND unread_message.room_id = message_event.room_id
         WHERE message_event.room_id = sc.id
           AND message_event.event_type = 'message.created'
           AND unread_message.message_kind = 'conversation'
           AND message_event.room_seq > coalesce(state.read_through_room_seq, 0)
           AND message_event.actor_id <> caller.id
       )::bigint AS unread_message_count,
       (latest.message_id IS NOT NULL)::boolean AS latest_message_present,
       coalesce(latest.message_id, '')::text AS latest_message_id,
       coalesce(latest.message_room_seq, 0)::bigint AS latest_message_room_seq,
       coalesce(latest.raw_message, '')::text AS latest_message_raw_message,
       latest.message_created_at AS latest_message_created_at,
       coalesce(latest.author_id, '')::text AS latest_message_author_id,
       coalesce(latest.author_kind, '')::text AS latest_message_author_kind,
       coalesce(latest.author_display_name, '')::text AS latest_message_author_display_name
FROM rooms sc
LEFT JOIN actors sc_creator
  ON sc_creator.id = sc.created_by_actor_id
 AND sc_creator.tenant_id = sc.tenant_id
JOIN rooms parent
  ON parent.id = sc.side_chat_of_room_id
 AND parent.tenant_id = sc.tenant_id
 AND parent.deleted_at IS NULL
 AND parent.deletion_started_at IS NULL
JOIN actors caller
  ON caller.tenant_id = parent.tenant_id
 AND caller.account_id = $1::text
 AND caller.kind = 'human'
JOIN active_room_members parent_membership
  ON parent_membership.room_id = parent.id
 AND parent_membership.actor_id = caller.id
JOIN active_room_members membership
  ON membership.room_id = sc.id
 AND membership.actor_id = caller.id
LEFT JOIN room_member_states state
  ON state.room_id = sc.id
 AND state.actor_id = caller.id
LEFT JOIN LATERAL (
    SELECT message.id AS message_id, event.room_seq AS message_room_seq,
           message.body AS raw_message, message.created_at AS message_created_at,
           author.id AS author_id, author.kind AS author_kind, author.display_name AS author_display_name
    FROM room_events event
    JOIN messages message ON message.id = event.resource_id AND message.room_id = event.room_id
    JOIN actors author ON author.id = message.author_actor_id AND author.tenant_id = message.tenant_id
    WHERE event.room_id = sc.id
      AND event.event_type = 'message.created'
      AND message.message_kind = 'conversation'
      AND message.card_context_message_id IS NULL
    ORDER BY event.room_seq DESC
    LIMIT 1
) latest ON true
WHERE sc.tenant_id = $2::text
  AND sc.side_chat_of_room_id IS NOT NULL
  AND sc.side_chat_kind = 'standard'
  AND (parent.direct_human_actor_id IS NULL OR parent.direct_human_actor_id = caller.id)
  AND sc.deleted_at IS NULL
  AND sc.deletion_started_at IS NULL
  AND ($3::boolean OR (sc.archived_at IS NULL AND parent.archived_at IS NULL))
  AND (
    ($4::text = 'exclude' AND NOT sc.quick_ask_ephemeral)
    OR ($4::text = 'only' AND sc.quick_ask_ephemeral)
    OR $4::text = 'include'
  )
ORDER BY (sc.archived_at IS NULL) DESC,
         COALESCE(latest.message_created_at, sc.updated_at) DESC,
         sc.id DESC`,

	"GetSideChatSummaryForAccount": `
SELECT sc.id, sc.tenant_id, sc.side_chat_of_room_id::text AS side_chat_of_room_id,
       sc.side_chat_kind, sc.memory_excluded, sc.mute_notifications,
       sc.name AS title,
       coalesce(sc.forked_from_message_id, '')::text AS forked_from_message_id,
       coalesce((
         SELECT link.work_item_id
         FROM work_item_room_links link
         WHERE link.tenant_id = sc.tenant_id
           AND link.room_id = sc.id
         ORDER BY (link.link_type = 'work') DESC, link.created_at ASC
         LIMIT 1
       ), '')::text AS bound_work_item_id,
       sc.quick_ask_ephemeral,
       coalesce(sc.reasoning_effort_override, '')::text AS reasoning_effort_override,
       CASE
         WHEN sc_creator.kind = 'agent' THEN 'agent_spawned'
         WHEN sc_creator.kind = 'human' THEN 'user_initiated'
         ELSE 'unknown'
       END::text AS subsession_origin,
       sc.created_at, sc.updated_at, sc.archived_at,
       (
         EXISTS (
           SELECT 1
           FROM agent_local_runs run
           JOIN agent_execution_contexts ctx ON ctx.context_key = run.context_key
           JOIN active_room_members agent_member
             ON agent_member.room_id = ctx.room_id
            AND agent_member.actor_id = ctx.agent_actor_id
            AND agent_member.membership_epoch_id = ctx.membership_epoch_id
           LEFT JOIN agent_registrations registration
             ON registration.actor_id = ctx.agent_actor_id
            AND registration.tenant_id = ctx.tenant_id
           LEFT JOIN local_computers computer
             ON computer.computer_id = registration.computer_id
            AND computer.removed_at IS NULL
           WHERE ctx.context_kind = 'meta'
             AND ctx.room_id = sc.id
             AND ctx.tenant_id = sc.tenant_id
             AND run.status_room_id IS NOT NULL
             AND NOT agent_local_run_replied(run.run_id)
             AND (
               run.status = 'running'
               OR (
                 run.status = 'queued'
                 AND (
                   coalesce(registration.computer_id, '') = ''
                   OR computer.status = 'online'
                 )
               )
             )
         )
       )::boolean AS is_running,
       CASE
         WHEN sc.mute_notifications THEN 0::bigint
         ELSE (
           SELECT count(*)
           FROM room_events message_event
           JOIN messages unread_message
             ON unread_message.id = message_event.resource_id
            AND unread_message.room_id = message_event.room_id
           WHERE message_event.room_id = sc.id
             AND message_event.event_type = 'message.created'
             AND unread_message.message_kind = 'conversation'
             AND message_event.room_seq > coalesce(state.read_through_room_seq, 0)
             AND message_event.actor_id <> caller.id
         )::bigint
       END AS unread_message_count,
       (latest.message_id IS NOT NULL)::boolean AS latest_message_present,
       coalesce(latest.message_id, '')::text AS latest_message_id,
       coalesce(latest.message_room_seq, 0)::bigint AS latest_message_room_seq,
       coalesce(latest.raw_message, '')::text AS latest_message_raw_message,
       latest.message_created_at AS latest_message_created_at,
       coalesce(latest.author_id, '')::text AS latest_message_author_id,
       coalesce(latest.author_kind, '')::text AS latest_message_author_kind,
       coalesce(latest.author_display_name, '')::text AS latest_message_author_display_name
FROM rooms sc
LEFT JOIN actors sc_creator
  ON sc_creator.id = sc.created_by_actor_id
 AND sc_creator.tenant_id = sc.tenant_id
JOIN rooms parent
  ON parent.id = sc.side_chat_of_room_id
 AND parent.tenant_id = sc.tenant_id
 AND parent.deleted_at IS NULL
JOIN actors caller
  ON caller.tenant_id = parent.tenant_id
 AND caller.account_id = $1::text
 AND caller.kind = 'human'
JOIN active_room_members membership
  ON membership.room_id = sc.id
 AND membership.actor_id = caller.id
LEFT JOIN room_member_states state
  ON state.room_id = sc.id
 AND state.actor_id = caller.id
LEFT JOIN LATERAL (
    SELECT message.id AS message_id, event.room_seq AS message_room_seq,
           message.body AS raw_message, message.created_at AS message_created_at,
           author.id AS author_id, author.kind AS author_kind, author.display_name AS author_display_name
    FROM room_events event
    JOIN messages message ON message.id = event.resource_id AND message.room_id = event.room_id
    JOIN actors author ON author.id = message.author_actor_id AND author.tenant_id = message.tenant_id
    WHERE event.room_id = sc.id
      AND event.event_type = 'message.created'
      AND message.message_kind = 'conversation'
      AND message.card_context_message_id IS NULL
    ORDER BY event.room_seq DESC
    LIMIT 1
) latest ON true
WHERE sc.id = $2::text
  AND sc.side_chat_of_room_id = $3::text
  AND sc.deleted_at IS NULL
  AND sc.deletion_started_at IS NULL
  AND (
    (sc.side_chat_kind = 'btw' AND sc.owner_human_actor_id = caller.id)
    OR (
      sc.side_chat_kind <> 'btw'
      AND (parent.direct_human_actor_id IS NULL OR parent.direct_human_actor_id = caller.id)
    )
  )`,

	"ListRoomsForTenantAccount": `
SELECT r.id, r.tenant_id, r.name, r.description, r.created_by_actor_id,
       coalesce((
         SELECT max(visible_event.room_seq)
         FROM room_events visible_event
         WHERE visible_event.room_id=r.id
           AND (participation.left_at IS NULL OR visible_event.room_seq<=participation.left_room_seq)
           AND NOT (
             visible_event.event_type='message.created' AND EXISTS (
               SELECT 1 FROM messages hidden_message
               WHERE hidden_message.id=visible_event.resource_id
                 AND hidden_message.room_id=visible_event.room_id
                 AND hidden_message.message_kind='task_terminal_notice'
             )
           )
       ),0)::bigint AS next_room_seq,
       r.created_at, r.updated_at,
       caller.id AS caller_actor_id,
       (participation.left_at IS NOT NULL)::boolean AS has_left,
       coalesce(state.read_through_room_seq,0)::bigint AS read_through_room_seq,
       CASE
         WHEN r.archived_at IS NOT NULL OR access_room.archived_at IS NOT NULL
           OR r.mute_notifications OR access_room.mute_notifications THEN 0::bigint
         ELSE (SELECT count(*) FROM room_events message_event
               JOIN messages unread_message
                 ON unread_message.id=message_event.resource_id
                AND unread_message.room_id=message_event.room_id
               WHERE message_event.room_id=r.id AND message_event.event_type='message.created' AND participation.left_at IS NULL
                 AND unread_message.message_kind='conversation'
                 AND message_event.room_seq>coalesce(state.read_through_room_seq,0)
                 AND message_event.actor_id<>caller.id)::bigint
       END AS unread_message_count,
       CASE
         WHEN r.archived_at IS NOT NULL OR access_room.archived_at IS NOT NULL
           OR r.mute_notifications OR access_room.mute_notifications THEN 0::bigint
         ELSE ((SELECT count(*) FROM messages mentioning
                WHERE mentioning.room_id=r.id AND mentioning.mentioned_actor_ids<>'{}'
                  AND caller.id=ANY(mentioning.mentioned_actor_ids) AND participation.left_at IS NULL
                  AND mentioning.room_seq>coalesce(state.read_through_room_seq,0)) +
               (SELECT count(*) FROM room_events comment_event
                WHERE comment_event.room_id=r.id AND comment_event.event_type='document.comment.changed'
                  AND participation.left_at IS NULL
                  AND comment_event.room_seq>coalesce(state.read_through_room_seq,0)
                  AND comment_event.payload->'attention_actor_ids' @> jsonb_build_array(caller.id)))::bigint
       END AS unread_mention_count,
       (latest.message_id IS NOT NULL)::boolean AS latest_message_present,
       coalesce(latest.message_id,'')::text AS latest_message_id,
       coalesce(latest.message_room_seq,0)::bigint AS latest_message_room_seq,
       coalesce(latest.raw_message,'')::text AS latest_message_raw_message,
       latest.message_created_at AS latest_message_created_at,
       coalesce(latest.author_id,'')::text AS latest_message_author_id,
       coalesce(latest.author_kind,'')::text AS latest_message_author_kind,
       coalesce(latest.author_display_name,'')::text AS latest_message_author_display_name,
       (r.direct_agent_actor_id IS NOT NULL)::boolean AS is_direct,
       coalesce(direct_peer.id,'')::text AS direct_peer_id,
       coalesce(direct_peer.kind,'')::text AS direct_peer_kind,
       coalesce(direct_peer.display_name,'')::text AS direct_peer_display_name,
       coalesce(direct_registration.status='active',false)::boolean AS direct_peer_active,
       coalesce(direct_registration.status='archived',false)::boolean AS direct_peer_archived,
       (r.parent_room_id IS NOT NULL)::boolean AS is_thread,
       coalesce(r.parent_room_id,'')::text AS parent_room_id,
       coalesce(r.root_message_id,'')::text AS root_message_id,
       coalesce(r.channel_kind,'')::text AS channel_kind,
       state.pinned_at,
       coalesce(r.archived_at, access_room.archived_at)::timestamptz AS archived_at,
       coalesce(preview.ids,'{}')::text[] AS member_preview_ids,
       coalesce(preview.kinds,'{}')::text[] AS member_preview_kinds,
       coalesce(preview.names,'{}')::text[] AS member_preview_names
FROM rooms r
JOIN actors caller ON caller.tenant_id=r.tenant_id AND caller.account_id=$1::text AND caller.kind='human'
JOIN rooms access_room
  ON access_room.id=COALESCE(r.parent_room_id, r.id)
 AND access_room.deleted_at IS NULL
JOIN active_room_members membership
  ON membership.room_id=access_room.id AND membership.actor_id=caller.id
LEFT JOIN room_member_states participation ON participation.room_id=access_room.id AND participation.actor_id=caller.id AND participation.participation_epoch_id=membership.membership_epoch_id
LEFT JOIN room_member_states state ON state.room_id=r.id AND state.actor_id=caller.id
LEFT JOIN actors direct_peer
  ON direct_peer.id=r.direct_agent_actor_id AND direct_peer.tenant_id=r.tenant_id
LEFT JOIN agent_registrations direct_registration
  ON direct_registration.actor_id=r.direct_agent_actor_id AND direct_registration.tenant_id=r.tenant_id
LEFT JOIN LATERAL (
    SELECT message.id AS message_id,event.room_seq AS message_room_seq,
           message.body AS raw_message,message.created_at AS message_created_at,
           author.id AS author_id,author.kind AS author_kind,author.display_name AS author_display_name
    FROM room_events event
    JOIN messages message ON message.id=event.resource_id AND message.room_id=event.room_id
    JOIN actors author ON author.id=message.author_actor_id AND author.tenant_id=message.tenant_id
    WHERE event.room_id=r.id AND event.event_type='message.created'
      AND (participation.left_at IS NULL OR event.room_seq<=participation.left_room_seq)
      AND message.message_kind='conversation'
      AND message.card_context_message_id IS NULL
    ORDER BY event.room_seq DESC
    LIMIT 1
) latest ON true
LEFT JOIN LATERAL (
    SELECT array_agg(first_member.id ORDER BY first_member.joined_at,first_member.id) AS ids,
           array_agg(first_member.kind ORDER BY first_member.joined_at,first_member.id) AS kinds,
           array_agg(first_member.display_name ORDER BY first_member.joined_at,first_member.id) AS names
    FROM (
        SELECT member_actor.id,member_actor.kind,member_actor.display_name,preview_member.joined_at
        FROM active_room_members preview_member
        JOIN actors member_actor
          ON member_actor.id=preview_member.actor_id AND member_actor.tenant_id=preview_member.tenant_id
        WHERE preview_member.room_id=access_room.id
        ORDER BY preview_member.joined_at,preview_member.actor_id
        LIMIT 9
    ) first_member
) preview ON true
WHERE r.tenant_id=$2::text
  AND r.deleted_at IS NULL
  AND r.side_chat_of_room_id IS NULL
  AND (r.parent_room_id IS NULL OR (participation.left_at IS NULL AND EXISTS (
      SELECT 1 FROM thread_room_list_actors listed
      WHERE listed.thread_room_id=r.id AND listed.actor_id=caller.id
  )))
  AND NOT EXISTS (
    SELECT 1 FROM work_item_room_links work_room
    WHERE work_room.tenant_id=r.tenant_id
      AND work_room.room_id=r.id
      AND work_room.link_type='work'
  )
  AND ($3::text = '' OR (r.created_at, r.id) > (
      SELECT created_at, id FROM rooms WHERE id=$3::text AND tenant_id=$2::text
  ))
ORDER BY r.created_at, r.id
LIMIT $4::int`,

	"ListRunningRoomIDsForTenantAccount": `
WITH caller AS MATERIALIZED (
  SELECT a.id, a.tenant_id
  FROM actors a
  WHERE a.account_id = $1::text
    AND a.tenant_id = $2::text
    AND a.kind = 'human'
),
caller_memberships AS MATERIALIZED (
  SELECT m.room_id, m.tenant_id, m.membership_epoch_id
  FROM caller
  JOIN active_room_members m
    ON m.actor_id = caller.id
),
caller_left_rooms AS MATERIALIZED (
  SELECT state.room_id
  FROM caller
  JOIN caller_memberships m ON true
  JOIN room_member_states state
    ON state.room_id = m.room_id
   AND state.actor_id = caller.id
   AND state.participation_epoch_id = m.membership_epoch_id
  WHERE state.left_at IS NOT NULL
),
active_meta_runs AS (
  SELECT run.run_id, run.context_key, run.status, run.status_room_id
  FROM agent_local_runs run
  WHERE run.status = 'running'
    AND run.status_room_id IS NOT NULL
  UNION ALL
  SELECT run.run_id, run.context_key, run.status, run.status_room_id
  FROM agent_local_runs run
  WHERE run.status = 'queued'
    AND run.status_room_id IS NOT NULL
)
SELECT room.id
FROM active_meta_runs run
JOIN agent_execution_contexts context
  ON context.context_key = run.context_key
 AND context.context_kind = 'meta'
 AND context.tenant_id = $2::text
JOIN caller ON caller.tenant_id = context.tenant_id
JOIN caller_memberships membership
  ON membership.room_id = context.room_id
JOIN active_room_members agent_member
  ON agent_member.room_id = context.room_id
 AND agent_member.actor_id = context.agent_actor_id
 AND agent_member.membership_epoch_id = context.membership_epoch_id
JOIN rooms room
  ON room.id = context.room_id
 AND room.tenant_id = context.tenant_id
 AND room.deleted_at IS NULL
 AND room.deletion_started_at IS NULL
 AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = caller.id)
JOIN rooms status_room
  ON status_room.id = run.status_room_id
 AND status_room.tenant_id = context.tenant_id
 AND status_room.deleted_at IS NULL
 AND status_room.deletion_started_at IS NULL
LEFT JOIN agent_registrations registration
  ON registration.actor_id = context.agent_actor_id
 AND registration.tenant_id = context.tenant_id
LEFT JOIN local_computers computer
  ON computer.computer_id = registration.computer_id
 AND computer.removed_at IS NULL
WHERE (
    run.status = 'running'
    OR (
      run.status = 'queued'
      AND (
        coalesce(registration.computer_id, '') = ''
        OR computer.status = 'online'
      )
    )
  )
  AND NOT EXISTS (
    SELECT 1
    FROM caller_left_rooms left_room
    WHERE left_room.room_id = CASE
      WHEN room.parent_room_id IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM rooms parent_room
         WHERE parent_room.id = room.parent_room_id
           AND parent_room.deleted_at IS NULL
       )
      THEN room.parent_room_id
      ELSE room.id
    END
  )
  AND (
    status_room.id = room.id
    OR NOT EXISTS (
      SELECT 1
      FROM caller_left_rooms left_room
      WHERE left_room.room_id = CASE
        WHEN status_room.parent_room_id IS NOT NULL
         AND EXISTS (
           SELECT 1
           FROM rooms parent_room
           WHERE parent_room.id = status_room.parent_room_id
             AND parent_room.deleted_at IS NULL
         )
        THEN status_room.parent_room_id
        ELSE status_room.id
      END
    )
  )
  AND (run.status <> 'running' OR NOT agent_local_run_replied(run.run_id))
UNION
SELECT room.id
FROM work_items item
JOIN caller ON caller.tenant_id = item.tenant_id
JOIN task_execution_generations generation
  ON generation.task_id = item.id
 AND generation.tenant_id = item.tenant_id
 AND generation.generation = item.task_execution_generation
JOIN agent_registrations registration
  ON registration.actor_id = generation.result_agent_actor_id
 AND registration.tenant_id = item.tenant_id
 AND registration.status = 'active'
LEFT JOIN local_computers computer
  ON computer.computer_id = registration.computer_id
 AND computer.removed_at IS NULL
CROSS JOIN LATERAL (
  SELECT origin.room_id
  FROM work_item_room_links origin
  WHERE origin.work_item_id = item.id
    AND origin.tenant_id = item.tenant_id
    AND origin.link_type = 'origin'
  UNION
  SELECT live.home_room_id AS room_id
  FROM voice_live_tasks live
  WHERE live.work_item_id = item.id
) task_link
JOIN rooms task_room
  ON task_room.id = task_link.room_id
 AND task_room.tenant_id = item.tenant_id
 AND task_room.deleted_at IS NULL
 AND task_room.deletion_started_at IS NULL
JOIN rooms room
  ON room.id = COALESCE(task_room.parent_room_id, task_room.id)
 AND room.tenant_id = item.tenant_id
 AND room.deleted_at IS NULL
 AND room.deletion_started_at IS NULL
JOIN caller_memberships membership
  ON membership.room_id = room.id
WHERE item.tenant_id = $2::text
  AND item.kind = 'task'
  AND item.archived_at IS NULL
  AND NOT item.quiet
  AND item.task_execution_generation IS NOT NULL
  AND item.task_execution_status = 'running'
  AND (
    coalesce(registration.computer_id, '') = ''
    OR computer.status = 'online'
    OR EXISTS (
      SELECT 1
      FROM agent_execution_contexts alter_ego_context
      JOIN agent_local_runs alter_ego_run
        ON alter_ego_run.context_key = alter_ego_context.context_key
      WHERE alter_ego_context.tenant_id = item.tenant_id
        AND alter_ego_context.context_kind = 'alter_ego'
        AND alter_ego_context.agent_actor_id = generation.result_agent_actor_id
        AND alter_ego_context.task_id = item.id
        AND alter_ego_run.status = 'running'
    )
  )
  AND NOT EXISTS (
    SELECT 1
    FROM caller_left_rooms left_room
    WHERE left_room.room_id = CASE
      WHEN task_room.parent_room_id IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM rooms parent_room
         WHERE parent_room.id = task_room.parent_room_id
           AND parent_room.deleted_at IS NULL
       )
      THEN task_room.parent_room_id
      ELSE task_room.id
    END
  )
  AND NOT EXISTS (
    SELECT 1
    FROM caller_left_rooms left_room
    WHERE left_room.room_id = CASE
      WHEN room.parent_room_id IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM rooms parent_room
         WHERE parent_room.id = room.parent_room_id
           AND parent_room.deleted_at IS NULL
       )
      THEN room.parent_room_id
      ELSE room.id
    END
  )
ORDER BY id`,

	"ListFailedRoomRunsForTenantAccount": `
WITH caller AS MATERIALIZED (
  SELECT a.id, a.tenant_id
  FROM actors a
  WHERE a.account_id = $1::text
    AND a.tenant_id = $2::text
    AND a.kind = 'human'
),
caller_memberships AS MATERIALIZED (
  SELECT m.room_id, m.membership_epoch_id
  FROM caller
  JOIN active_room_members m
    ON m.actor_id = caller.id
),
caller_left_rooms AS MATERIALIZED (
  SELECT state.room_id
  FROM caller
  JOIN caller_memberships m ON true
  JOIN room_member_states state
    ON state.room_id = m.room_id
   AND state.actor_id = caller.id
   AND state.participation_epoch_id = m.membership_epoch_id
  WHERE state.left_at IS NOT NULL
),
eligible_rooms AS MATERIALIZED (
  SELECT room.id AS room_id,
         room.tenant_id,
         caller.id AS caller_actor_id
  FROM caller
  JOIN caller_memberships membership ON true
  JOIN rooms room
    ON room.id = membership.room_id
   AND room.tenant_id = caller.tenant_id
  WHERE room.deleted_at IS NULL
    AND room.deletion_started_at IS NULL
    AND NOT room.mute_notifications
    AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = caller.id)
    AND NOT EXISTS (
      SELECT 1
      FROM caller_left_rooms left_room
      WHERE left_room.room_id = CASE
        WHEN room.parent_room_id IS NOT NULL
         AND EXISTS (
           SELECT 1
           FROM rooms parent_room
           WHERE parent_room.id = room.parent_room_id
             AND parent_room.deleted_at IS NULL
         )
        THEN room.parent_room_id
        ELSE room.id
      END
    )
),
context_latest AS (
  SELECT er.room_id,
         er.tenant_id,
         er.caller_actor_id,
         context.agent_actor_id,
         latest_run.run_id,
         latest_run.status,
         latest_run.status_room_id,
         latest_run.status_room_name,
         latest_run.created_at,
         latest_run.failed_at,
         latest_run.attempt_count,
         latest_run.visibility_kind,
         latest_run.visibility_title,
         latest_run.terminal
  FROM eligible_rooms er
  JOIN active_room_members agent_member
    ON agent_member.room_id = er.room_id
  JOIN agent_execution_contexts context
    ON context.agent_actor_id = agent_member.actor_id
   AND context.room_id = agent_member.room_id
   AND context.context_kind = 'meta'
   AND context.room_id IS NOT NULL
   AND context.tenant_id = er.tenant_id
   AND context.membership_epoch_id = agent_member.membership_epoch_id
  CROSS JOIN LATERAL (
    SELECT run.run_id,
           run.status,
           coalesce(run.status_room_id, '')::text AS status_room_id,
           coalesce(CASE WHEN run.status_room_id IS NOT NULL AND run.status_room_id <> er.room_id THEN status_room.name END, '')::text AS status_room_name,
           run.created_at,
           COALESCE(run.finished_at, run.updated_at)::timestamptz AS failed_at,
           run.attempt_count,
           run.visibility_kind,
           coalesce(run.visibility_title, '')::text AS visibility_title,
           run.terminal
    FROM agent_local_runs run
    LEFT JOIN rooms status_room
      ON status_room.id = CASE
           WHEN run.status_room_id IS NOT NULL AND run.status_room_id <> er.room_id
             THEN run.status_room_id
         END
     AND status_room.tenant_id = er.tenant_id
     AND status_room.deleted_at IS NULL
     AND status_room.deletion_started_at IS NULL
    WHERE run.context_key = context.context_key
      AND run.created_at > now() - interval '7 days'
      AND (
        run.status_room_id IS NULL
        OR run.status_room_id = er.room_id
        OR (
          status_room.id IS NOT NULL
          AND (status_room.side_chat_kind <> 'btw' OR status_room.owner_human_actor_id = er.caller_actor_id)
          AND NOT EXISTS (
            SELECT 1
            FROM caller_left_rooms left_room
            WHERE left_room.room_id = CASE
              WHEN status_room.parent_room_id IS NOT NULL
               AND EXISTS (
                 SELECT 1
                 FROM rooms parent_room
                 WHERE parent_room.id = status_room.parent_room_id
                   AND parent_room.deleted_at IS NULL
               )
              THEN status_room.parent_room_id
              ELSE status_room.id
            END
          )
        )
      )
    ORDER BY run.created_at DESC, run.run_id DESC
    LIMIT 1
  ) latest_run
),
latest AS (
  SELECT DISTINCT ON (cl.room_id)
         cl.room_id,
         cl.run_id,
         cl.status,
         cl.status_room_id,
         cl.status_room_name,
         cl.tenant_id,
         cl.caller_actor_id,
         cl.agent_actor_id,
         cl.failed_at,
         cl.attempt_count,
         cl.visibility_kind,
         cl.visibility_title,
         cl.terminal
  FROM context_latest cl
  ORDER BY cl.room_id, cl.created_at DESC, cl.run_id DESC
)
SELECT latest.room_id,
       latest.run_id,
       latest.status_room_id,
       latest.status_room_name,
       latest.agent_actor_id,
       coalesce(agent.display_name, '')::text AS agent_display_name,
       latest.failed_at,
       latest.attempt_count,
       coalesce((SELECT max(event.event_ordinal) FROM agent_runtime_status_events event
                 WHERE event.local_run_id = latest.run_id), 0)::bigint AS event_ordinal,
       coalesce(agent_local_run_effective_visibility_kind(latest.run_id, latest.visibility_kind), '')::text AS visibility_kind,
       latest.visibility_title,
       latest.terminal,
       coalesce(latest_event.summary, '')::text AS latest_activity
FROM latest
JOIN actors agent ON agent.id = latest.agent_actor_id AND agent.tenant_id = latest.tenant_id
LEFT JOIN LATERAL (
  SELECT left(summary_eval.summary, 300)::text AS summary
  FROM agent_runtime_status_events event
  CROSS JOIN LATERAL (
    SELECT btrim(
      CASE
        WHEN event.event_type = 'activity.started'
          THEN COALESCE(event.payload->>'title', '')
        WHEN event.event_type = 'status.changed' AND COALESCE(event.payload->>'status', '') <> 'stopped'
          THEN COALESCE(event.payload->>'title', '')
        WHEN event.event_type = 'plan.updated'
          THEN COALESCE(
            (SELECT step->>'content'
             FROM jsonb_array_elements(
               CASE WHEN jsonb_typeof(event.payload->'steps') = 'array'
                    THEN event.payload->'steps' ELSE '[]'::jsonb END
             ) step
             WHERE step->>'status' = 'in_progress'
             LIMIT 1),
            ''
          )
        ELSE ''
      END
    ) AS summary
  ) summary_eval
  WHERE event.local_run_id = latest.run_id
    AND event.event_type IN ('activity.started', 'status.changed', 'plan.updated')
    AND summary_eval.summary <> ''
  ORDER BY event.event_ordinal DESC
  LIMIT 1
) latest_event ON true
WHERE latest.status = 'failed'
  AND NOT EXISTS (
    SELECT 1
    FROM human_dismissed_failed_runs dismissed
    WHERE dismissed.tenant_id = latest.tenant_id
      AND dismissed.actor_id = latest.caller_actor_id
      AND dismissed.run_id = latest.run_id
  )
ORDER BY latest.room_id`,

	"ListTenantRunningTasks": `
WITH caller AS MATERIALIZED (
  SELECT a.id, a.tenant_id
  FROM actors a
  WHERE a.account_id = $2::text
    AND a.tenant_id = $1::text
    AND a.kind = 'human'
),
caller_memberships AS MATERIALIZED (
  SELECT m.room_id, m.tenant_id, m.membership_epoch_id
  FROM caller
  JOIN active_room_members m
    ON m.actor_id = caller.id
),
caller_left_rooms AS MATERIALIZED (
  SELECT state.room_id
  FROM caller
  JOIN caller_memberships m ON true
  JOIN room_member_states state
    ON state.room_id = m.room_id
   AND state.actor_id = caller.id
   AND state.participation_epoch_id = m.membership_epoch_id
  WHERE state.left_at IS NOT NULL
)
SELECT item.id AS task_id,
       item.id AS work_item_id,
       item.title,
       origin_room.id AS origin_room_id,
       coalesce(generation.result_agent_actor_id, '')::text AS assignee_agent_id,
       coalesce(assignee.display_name, '')::text AS assignee_name,
       coalesce(assignee_room.id, '')::text AS assignee_room_id,
       COALESCE(generation.created_at, item.created_at)::timestamptz AS started_at,
       coalesce(latest_event.summary, '')::text AS latest_summary,
       coalesce(item.task_execution_status, 'running')::text AS status,
       item.quiet
FROM work_items item
JOIN caller ON caller.tenant_id = item.tenant_id
LEFT JOIN work_item_room_links origin_link
  ON origin_link.work_item_id = item.id
 AND origin_link.tenant_id = item.tenant_id
 AND origin_link.link_type = 'origin'
LEFT JOIN voice_live_tasks voice_task
  ON voice_task.work_item_id = item.id
JOIN rooms origin_room
  ON origin_room.id = COALESCE(origin_link.room_id, voice_task.home_room_id)
 AND origin_room.tenant_id = item.tenant_id
 AND origin_room.deleted_at IS NULL
 AND origin_room.deletion_started_at IS NULL
JOIN rooms access_room
  ON access_room.id = COALESCE(origin_room.parent_room_id, origin_room.id)
 AND access_room.tenant_id = item.tenant_id
 AND access_room.deleted_at IS NULL
 AND access_room.deletion_started_at IS NULL
JOIN caller_memberships membership
  ON membership.room_id = access_room.id
LEFT JOIN task_execution_generations generation
  ON generation.task_id = item.id
 AND generation.tenant_id = item.tenant_id
 AND generation.generation = item.task_execution_generation
LEFT JOIN actors assignee
  ON assignee.id = generation.result_agent_actor_id
 AND assignee.tenant_id = item.tenant_id
LEFT JOIN rooms assignee_room
  ON assignee_room.tenant_id = item.tenant_id
 AND assignee_room.direct_human_actor_id = caller.id
 AND assignee_room.direct_agent_actor_id = generation.result_agent_actor_id
 AND assignee_room.deleted_at IS NULL
 AND assignee_room.deletion_started_at IS NULL
 AND EXISTS (
   SELECT 1
   FROM caller_memberships direct_member
   WHERE direct_member.room_id = assignee_room.id
     AND direct_member.tenant_id = assignee_room.tenant_id
 )
 AND NOT EXISTS (
   SELECT 1
   FROM caller_left_rooms left_room
   WHERE left_room.room_id = CASE
     WHEN assignee_room.parent_room_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM rooms parent_room
        WHERE parent_room.id = assignee_room.parent_room_id
          AND parent_room.deleted_at IS NULL
      )
     THEN assignee_room.parent_room_id
     ELSE assignee_room.id
   END
 )
LEFT JOIN agent_execution_contexts task_ctx
  ON task_ctx.context_kind = 'alter_ego'
 AND task_ctx.agent_actor_id = generation.result_agent_actor_id
 AND task_ctx.task_id = item.id
LEFT JOIN LATERAL (
  SELECT task_run.run_id
  FROM agent_local_runs task_run
  WHERE task_run.context_key = task_ctx.context_key
    AND task_run.status <> 'queued'
  ORDER BY task_run.created_at DESC, task_run.run_id DESC
  LIMIT 1
) latest_run ON task_ctx.context_key IS NOT NULL
LEFT JOIN LATERAL (
  SELECT left(summary_eval.summary, 300)::text AS summary
  FROM agent_runtime_status_events event
  CROSS JOIN LATERAL (
    SELECT btrim(
      CASE
        WHEN event.event_type IN ('status.changed', 'activity.started')
          THEN COALESCE(event.payload->>'title', '')
        WHEN event.event_type = 'plan.updated'
          THEN COALESCE(
            (SELECT step->>'content'
             FROM jsonb_array_elements(
               CASE WHEN jsonb_typeof(event.payload->'steps') = 'array'
                    THEN event.payload->'steps' ELSE '[]'::jsonb END
             ) step
             WHERE step->>'status' = 'in_progress'
             LIMIT 1),
            ''
          )
        ELSE ''
      END
    ) AS summary
  ) summary_eval
  WHERE event.local_run_id = latest_run.run_id
    AND event.event_type IN ('activity.started', 'status.changed', 'plan.updated')
    AND summary_eval.summary <> ''
  ORDER BY event.event_ordinal DESC
  LIMIT 1
) latest_event ON latest_run.run_id IS NOT NULL
WHERE item.tenant_id = $1::text
  AND item.kind = 'task'
  AND item.archived_at IS NULL
  AND NOT item.quiet
  AND item.task_execution_status IN ('running', 'waiting_for_approval')
  AND NOT EXISTS (
    SELECT 1
    FROM caller_left_rooms left_room
    WHERE left_room.room_id = CASE
      WHEN origin_room.parent_room_id IS NOT NULL
       AND EXISTS (
         SELECT 1
         FROM rooms parent_room
         WHERE parent_room.id = origin_room.parent_room_id
           AND parent_room.deleted_at IS NULL
       )
      THEN origin_room.parent_room_id
      ELSE origin_room.id
    END
  )
ORDER BY item.created_at, item.id
LIMIT 100`,
}

func seedSidebarDifferentialDataset(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	ctx := t.Context()

	seedSQL := `
BEGIN;
ALTER TABLE room_events DISABLE TRIGGER USER;

INSERT INTO accounts(id, password_hash, email) VALUES
  ('acct_sdiff_owner', 'hash', 'sdiff-owner@example.com'),
  ('acct_sdiff_peer',  'hash', 'sdiff-peer@example.com'),
  ('acct_sdiff_other', 'hash', 'sdiff-other@example.com');

INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
  ('actor_sdiff_owner',         'tenant_sdiff_main',  'human', 'Owner Human',    'acct_sdiff_owner', NULL),
  ('actor_sdiff_peer',          'tenant_sdiff_main',  'human', 'Peer Human',     'acct_sdiff_peer',  NULL),
  ('actor_sdiff_other',         'tenant_sdiff_other', 'human', 'Other Human',    'acct_sdiff_other', NULL),
  ('actor_sdiff_agent_online',  'tenant_sdiff_main',  'agent', 'Online Agent',   NULL, 'sdiff_online'),
  ('actor_sdiff_agent_offline', 'tenant_sdiff_main',  'agent', 'Offline Agent',  NULL, 'sdiff_offline'),
  ('actor_sdiff_agent_removed', 'tenant_sdiff_main',  'agent', 'Removed Agent',  NULL, 'sdiff_removed'),
  ('actor_sdiff_agent_cloud',   'tenant_sdiff_main',  'agent', 'Cloud Agent',    NULL, 'sdiff_cloud'),
  ('actor_sdiff_agent_arch',    'tenant_sdiff_main',  'agent', 'Archived Agent', NULL, 'sdiff_archived'),
  ('actor_sdiff_other_agent',   'tenant_sdiff_other', 'agent', 'Other Agent',    NULL, 'sdiff_other_ag');

-- Extra agents to exceed the 9-member avatar mosaic cap in room_group_active
INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
SELECT 'actor_sdiff_extra_' || lpad(i::text, 2, '0'), 'tenant_sdiff_main', 'agent', 'Extra Agent ' || i, NULL, 'sdiff_extra_' || i
FROM generate_series(1, 10) AS i;

INSERT INTO local_computers(computer_id, display_name, status, owner_tenant_id, owner_actor_id, runtime_inventory, workspace_grants, runtime_diagnostics, removed_at) VALUES
  ('comp_sdiff_online',  'Online Comp',  'online',  'tenant_sdiff_main', 'actor_sdiff_owner', '["codex"]', '[]', '[]', NULL),
  ('comp_sdiff_offline', 'Offline Comp', 'offline', 'tenant_sdiff_main', 'actor_sdiff_owner', '["codex"]', '[]', '[]', NULL),
  ('comp_sdiff_removed', 'Removed Comp', 'removed', 'tenant_sdiff_main', 'actor_sdiff_owner', '["codex"]', '[]', '[]', now() - interval '1 hour');

INSERT INTO agent_registrations(actor_id, tenant_id, agent_management_id, status, instructions, runtime_model, created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id, archived_at, archived_by_actor_id) VALUES
  ('actor_sdiff_agent_online',  'tenant_sdiff_main',  'mgmt_sdiff_online',  'active',   'Online',   'gpt-5', 'actor_sdiff_owner', 'comp_sdiff_online',  'codex', 'g1', NULL,                     NULL),
  ('actor_sdiff_agent_offline', 'tenant_sdiff_main',  'mgmt_sdiff_offline', 'active',   'Offline',  'gpt-5', 'actor_sdiff_owner', 'comp_sdiff_offline', 'codex', 'g1', NULL,                     NULL),
  ('actor_sdiff_agent_removed', 'tenant_sdiff_main',  'mgmt_sdiff_removed', 'active',   'Removed',  'gpt-5', 'actor_sdiff_owner', 'comp_sdiff_removed', 'codex', 'g1', NULL,                     NULL),
  ('actor_sdiff_agent_cloud',   'tenant_sdiff_main',  'mgmt_sdiff_cloud',   'revoked',  'Cloud',    'gpt-5', 'actor_sdiff_owner', NULL,                 NULL,    NULL, NULL,                     NULL),
  ('actor_sdiff_agent_arch',    'tenant_sdiff_main',  'mgmt_sdiff_arch',    'archived', 'Archived', 'gpt-5', 'actor_sdiff_owner', 'comp_sdiff_online',  'codex', 'g1', now() - interval '2 days', 'actor_sdiff_owner'),
  ('actor_sdiff_owner',         'tenant_sdiff_main',  'mgmt_sdiff_dual',    'active',   'Dual',     'gpt-5', 'actor_sdiff_owner', 'comp_sdiff_online',  'codex', 'g1', NULL,                     NULL),
  ('actor_sdiff_other_agent',   'tenant_sdiff_other', 'mgmt_sdiff_other',   'active',   'Other',    'gpt-5', 'actor_sdiff_other', 'comp_sdiff_online',  'codex', 'g1', NULL,                     NULL);

-- Primary rooms: direct, group, archived, muted, departed, empty, work-bound, deleted, deleting, cross-tenant leak guard, room.updated event parity, dual-identity failed run, other-tenant
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, direct_human_actor_id, direct_agent_actor_id, mute_notifications, archived_at, archived_by_actor_id, deletion_started_at, deletion_started_by_actor_id, deleted_at, deleted_by_actor_id, created_at, updated_at) VALUES
  ('room_dm_online',          'tenant_sdiff_main',  'DM Online',       'actor_sdiff_owner', 'actor_sdiff_owner', 'actor_sdiff_agent_online',  false, NULL,                     NULL,                NULL,                      NULL,               NULL,                     NULL,               now() - interval '60 minutes', now() - interval '60 minutes'),
  ('room_dm_offline',         'tenant_sdiff_main',  'DM Offline',      'actor_sdiff_owner', 'actor_sdiff_owner', 'actor_sdiff_agent_offline', false, NULL,                     NULL,                NULL,                      NULL,               NULL,                     NULL,               now() - interval '59 minutes', now() - interval '59 minutes'),
  ('room_dm_cloud',           'tenant_sdiff_main',  'DM Cloud',        'actor_sdiff_owner', 'actor_sdiff_owner', 'actor_sdiff_agent_cloud',   false, NULL,                     NULL,                NULL,                      NULL,               NULL,                     NULL,               now() - interval '58 minutes', now() - interval '58 minutes'),
  ('room_dm_archived',        'tenant_sdiff_main',  'DM Archived',     'actor_sdiff_owner', 'actor_sdiff_owner', 'actor_sdiff_agent_arch',    false, now() - interval '1 day', 'actor_sdiff_owner', NULL,                      NULL,               NULL,                     NULL,               now() - interval '57 minutes', now() - interval '57 minutes'),
  ('room_group_active',       'tenant_sdiff_main',  'Group Active',    'actor_sdiff_owner', NULL,                NULL,                        false, NULL,                     NULL,                NULL,                      NULL,               NULL,                     NULL,               now() - interval '56 minutes', now() - interval '56 minutes'),
  ('room_group_muted',        'tenant_sdiff_main',  'Group Muted',     'actor_sdiff_owner', NULL,                NULL,                        true,  NULL,                     NULL,                NULL,                      NULL,               NULL,                     NULL,               now() - interval '55 minutes', now() - interval '55 minutes'),
  ('room_group_departed',     'tenant_sdiff_main',  'Group Left',      'actor_sdiff_owner', NULL,                NULL,                        false, NULL,                     NULL,                NULL,                      NULL,               NULL,                     NULL,               now() - interval '54 minutes', now() - interval '54 minutes'),
  ('room_group_empty',        'tenant_sdiff_main',  'Group Empty',     'actor_sdiff_owner', NULL,                NULL,                        false, NULL,                     NULL,                NULL,                      NULL,               NULL,                     NULL,               now() - interval '53 minutes', now() - interval '53 minutes'),
  ('room_work_bound',         'tenant_sdiff_main',  'Work Bound',      'actor_sdiff_owner', NULL,                NULL,                        false, NULL,                     NULL,                NULL,                      NULL,               NULL,                     NULL,               now() - interval '52 minutes', now() - interval '52 minutes'),
  ('room_deleted',            'tenant_sdiff_main',  'Deleted Room',    'actor_sdiff_owner', NULL,                NULL,                        false, NULL,                     NULL,                now() - interval '2 hours', 'actor_sdiff_owner', now() - interval '1 hour', 'actor_sdiff_owner', now() - interval '51 minutes', now() - interval '51 minutes'),
  ('room_deleting',           'tenant_sdiff_main',  'Deleting',        'actor_sdiff_owner', NULL,                NULL,                        false, NULL,                     NULL,                now() - interval '2 hours', 'actor_sdiff_owner', NULL,                     NULL,               now() - interval '50 minutes', now() - interval '50 minutes'),
  ('room_cross_tenant_leak',  'tenant_sdiff_main',  'Cross Tenant',    'actor_sdiff_owner', NULL,                NULL,                        false, NULL,                     NULL,                NULL,                      NULL,               NULL,                     NULL,               now() - interval '49 minutes 30 seconds', now() - interval '49 minutes 30 seconds'),
  ('room_updated_only',       'tenant_sdiff_main',  'Updated Event',   'actor_sdiff_owner', NULL,                NULL,                        false, NULL,                     NULL,                NULL,                      NULL,               NULL,                     NULL,               now() - interval '49 minutes 15 seconds', now() - interval '49 minutes 15 seconds'),
  ('room_dual_identity_fail', 'tenant_sdiff_main',  'Dual Identity',   'actor_sdiff_owner', NULL,                NULL,                        false, NULL,                     NULL,                NULL,                      NULL,               NULL,                     NULL,               now() - interval '49 minutes 5 seconds',  now() - interval '49 minutes 5 seconds'),
  ('room_other_tenant',       'tenant_sdiff_other', 'Other Tenant',    'actor_sdiff_other', NULL,                NULL,                        false, NULL,                     NULL,                NULL,                      NULL,               NULL,                     NULL,               now() - interval '49 minutes', now() - interval '49 minutes');

-- Thread root message and thread on room_group_active
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind) VALUES
  ('msg_thread_root', 'tenant_sdiff_main', 'room_group_active', 'actor_sdiff_owner', 'Root', '[{"type":"text","text":"Root"}]'::jsonb, 'conversation');

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id, created_at, updated_at) VALUES
  ('room_thread_listed', 'tenant_sdiff_main', 'Listed Thread', 'actor_sdiff_owner', 'room_group_active', 'msg_thread_root', now() - interval '48 minutes', now() - interval '48 minutes');

-- Side chats covering every run, mute, archive, ephemeral, empty, btw, and parent combination
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, side_chat_of_room_id, side_chat_kind, owner_human_actor_id, memory_excluded, mute_notifications, quick_ask_ephemeral, archived_at, archived_by_actor_id, created_at, updated_at) VALUES
  ('sc_running',            'tenant_sdiff_main', 'SC Running',      'actor_sdiff_agent_online', 'room_dm_online',    'standard', 'actor_sdiff_owner', false, false, false, NULL,                     NULL,                now() - interval '40 minutes', now() - interval '40 minutes'),
  ('sc_replied',            'tenant_sdiff_main', 'SC Replied',      'actor_sdiff_owner',        'room_dm_online',    'standard', 'actor_sdiff_owner', false, false, false, NULL,                     NULL,                now() - interval '39 minutes', now() - interval '39 minutes'),
  ('sc_queued_online',      'tenant_sdiff_main', 'SC Queued On',    'actor_sdiff_owner',        'room_dm_online',    'standard', 'actor_sdiff_owner', false, false, false, NULL,                     NULL,                now() - interval '38 minutes', now() - interval '38 minutes'),
  ('sc_queued_offline',     'tenant_sdiff_main', 'SC Queued Off',   'actor_sdiff_owner',        'room_dm_online',    'standard', 'actor_sdiff_owner', false, false, false, NULL,                     NULL,                now() - interval '37 minutes', now() - interval '37 minutes'),
  ('sc_queued_removed',     'tenant_sdiff_main', 'SC Queued Rem',   'actor_sdiff_owner',        'room_dm_online',    'standard', 'actor_sdiff_owner', false, false, false, NULL,                     NULL,                now() - interval '36 minutes', now() - interval '36 minutes'),
  ('sc_finished_only',      'tenant_sdiff_main', 'SC Finished',     'actor_sdiff_owner',        'room_dm_online',    'standard', 'actor_sdiff_owner', false, false, false, NULL,                     NULL,                now() - interval '35 minutes', now() - interval '35 minutes'),
  ('sc_stale_epoch',        'tenant_sdiff_main', 'SC Stale Epoch',  'actor_sdiff_owner',        'room_dm_online',    'standard', 'actor_sdiff_owner', false, false, false, NULL,                     NULL,                now() - interval '34 minutes', now() - interval '34 minutes'),
  ('sc_null_status_room',   'tenant_sdiff_main', 'SC Null Status',  'actor_sdiff_owner',        'room_dm_online',    'standard', 'actor_sdiff_owner', false, false, false, NULL,                     NULL,                now() - interval '33 minutes', now() - interval '33 minutes'),
  ('sc_muted',              'tenant_sdiff_main', 'SC Muted',        'actor_sdiff_owner',        'room_dm_online',    'standard', 'actor_sdiff_owner', false, true,  false, NULL,                     NULL,                now() - interval '32 minutes', now() - interval '32 minutes'),
  ('sc_archived',           'tenant_sdiff_main', 'SC Archived',     'actor_sdiff_owner',        'room_dm_online',    'standard', 'actor_sdiff_owner', false, false, false, now() - interval '2 hours', 'actor_sdiff_owner', now() - interval '31 minutes', now() - interval '31 minutes'),
  ('sc_archived_parent',    'tenant_sdiff_main', 'SC Arch Parent',  'actor_sdiff_owner',        'room_dm_archived',  'standard', 'actor_sdiff_owner', false, false, false, NULL,                     NULL,                now() - interval '30 minutes', now() - interval '30 minutes'),
  ('sc_ephemeral',          'tenant_sdiff_main', 'SC Ephemeral',    'actor_sdiff_owner',        'room_dm_online',    'standard', 'actor_sdiff_owner', false, false, true,  NULL,                     NULL,                now() - interval '29 minutes', now() - interval '29 minutes'),
  ('sc_empty',              'tenant_sdiff_main', 'SC Empty',        'actor_sdiff_owner',        'room_dm_online',    'standard', 'actor_sdiff_owner', false, false, false, NULL,                     NULL,                now() - interval '28 minutes', now() - interval '28 minutes'),
  ('sc_group_std',          'tenant_sdiff_main', 'SC Group Std',    'actor_sdiff_owner',        'room_group_active', 'standard', 'actor_sdiff_owner', false, false, false, NULL,                     NULL,                now() - interval '27 minutes', now() - interval '27 minutes'),
  ('sc_cross_tenant_leak',  'tenant_sdiff_main', 'SC Cross Tenant', 'actor_sdiff_owner',        'room_dm_online',    'standard', 'actor_sdiff_owner', false, false, false, NULL,                     NULL,                now() - interval '26 minutes 30 seconds', now() - interval '26 minutes 30 seconds'),
  ('sc_room_updated_only',  'tenant_sdiff_main', 'SC Updated Ev',   'actor_sdiff_owner',        'room_dm_online',    'standard', 'actor_sdiff_owner', false, false, false, NULL,                     NULL,                now() - interval '26 minutes 15 seconds', now() - interval '26 minutes 15 seconds'),
  ('sc_btw_owner',          'tenant_sdiff_main', 'SC BTW Owner',    'actor_sdiff_owner',        'room_group_active', 'btw',      'actor_sdiff_owner', true,  true,  false, NULL,                     NULL,                now() - interval '26 minutes', now() - interval '26 minutes'),
  ('sc_btw_peer',           'tenant_sdiff_main', 'SC BTW Peer',     'actor_sdiff_peer',         'room_group_active', 'btw',      'actor_sdiff_peer',  true,  true,  false, NULL,                     NULL,                now() - interval '25 minutes', now() - interval '25 minutes');

-- Memberships
INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id, joined_at)
SELECT r.id, r.tenant_id, 'actor_sdiff_owner', 'owner', 'actor_sdiff_owner', 'ep_own_' || r.id, now() - interval '100 minutes'
FROM rooms r
WHERE r.tenant_id = 'tenant_sdiff_main' AND r.parent_room_id IS NULL;

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id, joined_at)
SELECT r.id, r.tenant_id, 'actor_sdiff_peer', 'member', 'actor_sdiff_owner', 'ep_peer_' || r.id, now() - interval '99 minutes'
FROM rooms r
WHERE r.tenant_id = 'tenant_sdiff_main'
  AND r.parent_room_id IS NULL
  AND r.direct_human_actor_id IS NULL
  AND r.id NOT IN ('sc_archived_parent');

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id, joined_at) VALUES
  ('room_other_tenant', 'tenant_sdiff_other', 'actor_sdiff_other',       'owner',  'actor_sdiff_other', 'ep_oth_1', now() - interval '100 minutes'),
  ('room_other_tenant', 'tenant_sdiff_other', 'actor_sdiff_other_agent', 'member', 'actor_sdiff_other', 'ep_oth_2', now() - interval '99 minutes'),
  ('room_dm_online',    'tenant_sdiff_main',  'actor_sdiff_agent_online',  'member', 'actor_sdiff_owner', 'ep_ag_dm_on',  now() - interval '98 minutes'),
  ('room_dm_offline',   'tenant_sdiff_main',  'actor_sdiff_agent_offline', 'member', 'actor_sdiff_owner', 'ep_ag_dm_off', now() - interval '98 minutes'),
  ('room_dm_cloud',     'tenant_sdiff_main',  'actor_sdiff_agent_cloud',   'member', 'actor_sdiff_owner', 'ep_ag_dm_cld', now() - interval '98 minutes'),
  ('room_dm_archived',  'tenant_sdiff_main',  'actor_sdiff_agent_arch',    'member', 'actor_sdiff_owner', 'ep_ag_dm_arc', now() - interval '98 minutes'),
  ('room_group_active', 'tenant_sdiff_main',  'actor_sdiff_agent_online',  'member', 'actor_sdiff_owner', 'ep_ag_grp_act', now() - interval '98 minutes'),
  ('room_group_muted',  'tenant_sdiff_main',  'actor_sdiff_agent_online',  'member', 'actor_sdiff_owner', 'ep_ag_grp_mut', now() - interval '98 minutes'),
  ('room_group_departed','tenant_sdiff_main', 'actor_sdiff_agent_online',  'member', 'actor_sdiff_owner', 'ep_ag_grp_dep', now() - interval '98 minutes');

-- Add 10 extra members to room_group_active to exercise LIMIT 9 avatar mosaic ordering
INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id, joined_at)
SELECT 'room_group_active', 'tenant_sdiff_main', 'actor_sdiff_extra_' || lpad(i::text, 2, '0'), 'member', 'actor_sdiff_owner', 'ep_extra_' || i, now() - ((90 - i) * interval '1 minute')
FROM generate_series(1, 10) AS i;

-- Add appropriate agents to side chats
INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id) VALUES
  ('sc_running',          'tenant_sdiff_main', 'actor_sdiff_agent_online',  'member', 'actor_sdiff_owner', 'ep_ag_sc_run'),
  ('sc_replied',          'tenant_sdiff_main', 'actor_sdiff_agent_online',  'member', 'actor_sdiff_owner', 'ep_ag_sc_rep'),
  ('sc_queued_online',    'tenant_sdiff_main', 'actor_sdiff_agent_online',  'member', 'actor_sdiff_owner', 'ep_ag_sc_qon'),
  ('sc_queued_offline',   'tenant_sdiff_main', 'actor_sdiff_agent_offline', 'member', 'actor_sdiff_owner', 'ep_ag_sc_qoff'),
  ('sc_queued_removed',   'tenant_sdiff_main', 'actor_sdiff_agent_removed', 'member', 'actor_sdiff_owner', 'ep_ag_sc_qrem'),
  ('sc_finished_only',    'tenant_sdiff_main', 'actor_sdiff_agent_online',  'member', 'actor_sdiff_owner', 'ep_ag_sc_fin'),
  ('sc_stale_epoch',      'tenant_sdiff_main', 'actor_sdiff_agent_online',  'member', 'actor_sdiff_owner', 'ep_ag_sc_cur'),
  ('sc_null_status_room', 'tenant_sdiff_main', 'actor_sdiff_agent_online',  'member', 'actor_sdiff_owner', 'ep_ag_sc_null'),
  ('sc_muted',            'tenant_sdiff_main', 'actor_sdiff_agent_online',  'member', 'actor_sdiff_owner', 'ep_ag_sc_mut'),
  ('sc_cross_tenant_leak','tenant_sdiff_main', 'actor_sdiff_agent_online',  'member', 'actor_sdiff_owner', 'ep_ag_sc_leak'),
  ('sc_room_updated_only','tenant_sdiff_main', 'actor_sdiff_agent_online',  'member', 'actor_sdiff_owner', 'ep_ag_sc_ru'),
  ('room_cross_tenant_leak','tenant_sdiff_main','actor_sdiff_agent_online', 'member', 'actor_sdiff_owner', 'ep_ag_rm_leak'),
  ('room_updated_only',   'tenant_sdiff_main', 'actor_sdiff_agent_online',  'member', 'actor_sdiff_owner', 'ep_ag_rm_ru'),
  ('sc_btw_owner',        'tenant_sdiff_main', 'actor_sdiff_agent_online',  'member', 'actor_sdiff_owner', 'ep_ag_sc_btwo'),
  ('sc_btw_peer',         'tenant_sdiff_main', 'actor_sdiff_agent_online',  'member', 'actor_sdiff_owner', 'ep_ag_sc_btwp');

-- Room member states: partial read, all read, zero read, departed room
INSERT INTO room_member_states(room_id, actor_id, read_through_room_seq, left_at, left_room_seq, participation_epoch_id) VALUES
  ('room_dm_online',      'actor_sdiff_owner', 2, NULL, 0, 'ep_own_room_dm_online'),
  ('room_dm_cloud',       'actor_sdiff_owner', 10, NULL, 0, 'ep_own_room_dm_cloud'),
  ('room_group_active',   'actor_sdiff_owner', 1, NULL, 0, 'ep_own_room_group_active'),
  ('room_group_departed', 'actor_sdiff_owner', 1, now() - interval '10 minutes', 2, 'ep_own_room_group_departed'),
  ('sc_running',          'actor_sdiff_owner', 1, NULL, 0, 'ep_own_sc_running'),
  ('sc_replied',          'actor_sdiff_owner', 0, NULL, 0, 'ep_own_sc_replied'),
  ('sc_queued_online',    'actor_sdiff_owner', 10, NULL, 0, 'ep_own_sc_queued_online'),
  ('sc_finished_only',    'actor_sdiff_owner', 1, NULL, 0, 'ep_own_sc_finished_only'),
  ('sc_muted',            'actor_sdiff_owner', 0, NULL, 0, 'ep_own_sc_muted');

-- Seed published messages & matching room_events across rooms and side chats
-- Helper pattern: insert room_events first, then messages with matching room_seq.
-- 1) room_dm_online: seq 1 (owner), seq 2 (agent, read), seq 3 (agent, unread + mention), seq 4 (task_terminal_notice), seq 5 (card context on seq 3), seq 6 (document.comment.changed mentioning owner), plus an unpublished message (room_seq IS NULL)
INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload) VALUES
  ('ev_dm_on_1', 'tenant_sdiff_main', 'room_dm_online', 1, 'message.created',          'actor_sdiff_owner',        'msg_dm_on_1', '{}'::jsonb),
  ('ev_dm_on_2', 'tenant_sdiff_main', 'room_dm_online', 2, 'message.created',          'actor_sdiff_agent_online', 'msg_dm_on_2', '{}'::jsonb),
  ('ev_dm_on_3', 'tenant_sdiff_main', 'room_dm_online', 3, 'message.created',          'actor_sdiff_agent_online', 'msg_dm_on_3', '{}'::jsonb),
  ('ev_dm_on_4', 'tenant_sdiff_main', 'room_dm_online', 4, 'message.created',          'actor_sdiff_agent_online', 'msg_dm_on_4', '{}'::jsonb),
  ('ev_dm_on_5', 'tenant_sdiff_main', 'room_dm_online', 5, 'message.created',          'actor_sdiff_agent_online', 'msg_dm_on_5', '{}'::jsonb),
  ('ev_dm_on_6', 'tenant_sdiff_main', 'room_dm_online', 6, 'document.comment.changed', 'actor_sdiff_agent_online', 'doc_1',       '{"attention_actor_ids":["actor_sdiff_owner"]}'::jsonb);

INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, room_seq, mentioned_actor_ids, card_context_message_id, created_at) VALUES
  ('msg_dm_on_1',     'tenant_sdiff_main', 'room_dm_online', 'actor_sdiff_owner',        'Own msg',        '[{"type":"text","text":"Own"}]'::jsonb,       'conversation',         1, '{}',                      NULL,         now() - interval '20 minutes'),
  ('msg_dm_on_2',     'tenant_sdiff_main', 'room_dm_online', 'actor_sdiff_agent_online', 'Read agent',     '[{"type":"text","text":"Read"}]'::jsonb,      'conversation',         2, '{}',                      NULL,         now() - interval '19 minutes'),
  ('msg_dm_on_3',     'tenant_sdiff_main', 'room_dm_online', 'actor_sdiff_agent_online', 'Unread mention', '[{"type":"text","text":"Unread"}]'::jsonb,    'conversation',         3, ARRAY['actor_sdiff_owner'],NULL,         now() - interval '18 minutes'),
  ('msg_dm_on_4',     'tenant_sdiff_main', 'room_dm_online', 'actor_sdiff_agent_online', 'Terminal note',  '[{"type":"text","text":"Term"}]'::jsonb,      'task_terminal_notice', 4, '{}',                      NULL,         now() - interval '17 minutes'),
  ('msg_dm_on_5',     'tenant_sdiff_main', 'room_dm_online', 'actor_sdiff_agent_online', 'Card reply',     '[{"type":"text","text":"Card"}]'::jsonb,      'conversation',         5, '{}',                      'msg_dm_on_3',now() - interval '16 minutes'),
  ('msg_dm_on_unpub', 'tenant_sdiff_main', 'room_dm_online', 'actor_sdiff_agent_online', 'Unpublished',    '[{"type":"text","text":"Draft"}]'::jsonb,     'conversation',         NULL, '{}',                   NULL,         now() - interval '15 minutes');

-- 2) room_dm_offline (no state row -> read_through=0), room_dm_cloud (all read), room_dm_archived, room_group_active, room_group_muted, room_group_departed (seq 1..4, left at 2), room_thread_listed
INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload) VALUES
  ('ev_dm_off_1', 'tenant_sdiff_main', 'room_dm_offline',     1, 'message.created', 'actor_sdiff_agent_offline', 'msg_dm_off_1', '{}'::jsonb),
  ('ev_dm_cld_1', 'tenant_sdiff_main', 'room_dm_cloud',       1, 'message.created', 'actor_sdiff_agent_cloud',   'msg_dm_cld_1', '{}'::jsonb),
  ('ev_dm_arc_1', 'tenant_sdiff_main', 'room_dm_archived',    1, 'message.created', 'actor_sdiff_agent_arch',    'msg_dm_arc_1', '{}'::jsonb),
  ('ev_grp_act_1','tenant_sdiff_main', 'room_group_active',   1, 'message.created', 'actor_sdiff_owner',         'msg_grp_act_1','{}'::jsonb),
  ('ev_grp_act_2','tenant_sdiff_main', 'room_group_active',   2, 'message.created', 'actor_sdiff_agent_online',  'msg_grp_act_2','{}'::jsonb),
  ('ev_grp_mut_1','tenant_sdiff_main', 'room_group_muted',    1, 'message.created', 'actor_sdiff_agent_online',  'msg_grp_mut_1','{}'::jsonb),
  ('ev_grp_dep_1','tenant_sdiff_main', 'room_group_departed', 1, 'message.created', 'actor_sdiff_agent_online',  'msg_grp_dep_1','{}'::jsonb),
  ('ev_grp_dep_2','tenant_sdiff_main', 'room_group_departed', 2, 'message.created', 'actor_sdiff_agent_online',  'msg_grp_dep_2','{}'::jsonb),
  ('ev_grp_dep_3','tenant_sdiff_main', 'room_group_departed', 3, 'message.created', 'actor_sdiff_agent_online',  'msg_grp_dep_3','{}'::jsonb),
  ('ev_thr_1',    'tenant_sdiff_main', 'room_thread_listed',  1, 'message.created', 'actor_sdiff_owner',         'msg_thr_1',    '{}'::jsonb),
  ('ev_thr_2',    'tenant_sdiff_main', 'room_thread_listed',  2, 'message.created', 'actor_sdiff_agent_online',  'msg_thr_2',    '{}'::jsonb);

INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, room_seq, created_at) VALUES
  ('msg_dm_off_1', 'tenant_sdiff_main', 'room_dm_offline',     'actor_sdiff_agent_offline', 'Offline hi', '[{"type":"text","text":"Offline hi"}]'::jsonb, 'conversation', 1, now() - interval '25 minutes'),
  ('msg_dm_cld_1', 'tenant_sdiff_main', 'room_dm_cloud',       'actor_sdiff_agent_cloud',   'Cloud hi',   '[{"type":"text","text":"Cloud hi"}]'::jsonb,   'conversation', 1, now() - interval '24 minutes'),
  ('msg_dm_arc_1', 'tenant_sdiff_main', 'room_dm_archived',    'actor_sdiff_agent_arch',    'Arch hi',    '[{"type":"text","text":"Arch hi"}]'::jsonb,    'conversation', 1, now() - interval '23 minutes'),
  ('msg_grp_act_1','tenant_sdiff_main', 'room_group_active',   'actor_sdiff_owner',         'Grp 1',      '[{"type":"text","text":"Grp 1"}]'::jsonb,      'conversation', 1, now() - interval '22 minutes'),
  ('msg_grp_act_2','tenant_sdiff_main', 'room_group_active',   'actor_sdiff_agent_online',  'Grp 2',      '[{"type":"text","text":"Grp 2"}]'::jsonb,      'conversation', 2, now() - interval '21 minutes'),
  ('msg_grp_mut_1','tenant_sdiff_main', 'room_group_muted',    'actor_sdiff_agent_online',  'Muted 1',    '[{"type":"text","text":"Muted 1"}]'::jsonb,    'conversation', 1, now() - interval '20 minutes'),
  ('msg_grp_dep_1','tenant_sdiff_main', 'room_group_departed', 'actor_sdiff_agent_online',  'Dep 1',      '[{"type":"text","text":"Dep 1"}]'::jsonb,      'conversation', 1, now() - interval '19 minutes'),
  ('msg_grp_dep_2','tenant_sdiff_main', 'room_group_departed', 'actor_sdiff_agent_online',  'Dep 2',      '[{"type":"text","text":"Dep 2"}]'::jsonb,      'conversation', 2, now() - interval '18 minutes'),
  ('msg_grp_dep_3','tenant_sdiff_main', 'room_group_departed', 'actor_sdiff_agent_online',  'Dep 3',      '[{"type":"text","text":"Dep 3"}]'::jsonb,      'conversation', 3, now() - interval '17 minutes'),
  ('msg_thr_1',    'tenant_sdiff_main', 'room_thread_listed',  'actor_sdiff_owner',         'Thr own',    '[{"type":"text","text":"Thr own"}]'::jsonb,    'conversation', 1, now() - interval '16 minutes'),
  ('msg_thr_2',    'tenant_sdiff_main', 'room_thread_listed',  'actor_sdiff_agent_online',  'Thr ag',     '[{"type":"text","text":"Thr ag"}]'::jsonb,     'conversation', 2, now() - interval '15 minutes');

-- 3) Side chat messages (leaving sc_empty with 0 messages)
INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload) VALUES
  ('ev_sc_run_1',  'tenant_sdiff_main', 'sc_running',         1, 'message.created', 'actor_sdiff_owner',        'msg_sc_run_1',  '{}'::jsonb),
  ('ev_sc_run_2',  'tenant_sdiff_main', 'sc_running',         2, 'message.created', 'actor_sdiff_agent_online', 'msg_sc_run_2',  '{}'::jsonb),
  ('ev_sc_run_3',  'tenant_sdiff_main', 'sc_running',         3, 'message.created', 'actor_sdiff_owner',        'msg_sc_run_3',  '{}'::jsonb),
  ('ev_sc_rep_1',  'tenant_sdiff_main', 'sc_replied',         1, 'message.created', 'actor_sdiff_agent_online', 'msg_sc_rep_1',  '{}'::jsonb),
  ('ev_sc_qon_1',  'tenant_sdiff_main', 'sc_queued_online',   1, 'message.created', 'actor_sdiff_agent_online', 'msg_sc_qon_1',  '{}'::jsonb),
  ('ev_sc_fin_1',  'tenant_sdiff_main', 'sc_finished_only',   1, 'message.created', 'actor_sdiff_agent_online', 'msg_sc_fin_1',  '{}'::jsonb),
  ('ev_sc_fin_2',  'tenant_sdiff_main', 'sc_finished_only',   2, 'message.created', 'actor_sdiff_agent_online', 'msg_sc_fin_2',  '{}'::jsonb),
  ('ev_sc_fin_3',  'tenant_sdiff_main', 'sc_finished_only',   3, 'message.created', 'actor_sdiff_agent_online', 'msg_sc_fin_3',  '{}'::jsonb),
  ('ev_sc_fin_4',  'tenant_sdiff_main', 'sc_finished_only',   4, 'message.created', 'actor_sdiff_agent_online', 'msg_sc_fin_4',  '{}'::jsonb),
  ('ev_sc_mut_1',  'tenant_sdiff_main', 'sc_muted',           1, 'message.created', 'actor_sdiff_agent_online', 'msg_sc_mut_1',  '{}'::jsonb),
  ('ev_sc_mut_2',  'tenant_sdiff_main', 'sc_muted',           2, 'message.created', 'actor_sdiff_agent_online', 'msg_sc_mut_2',  '{}'::jsonb),
  ('ev_sc_arc_1',  'tenant_sdiff_main', 'sc_archived',        1, 'message.created', 'actor_sdiff_agent_online', 'msg_sc_arc_1',  '{}'::jsonb),
  ('ev_sc_ep_1',   'tenant_sdiff_main', 'sc_ephemeral',       1, 'message.created', 'actor_sdiff_agent_online', 'msg_sc_ep_1',   '{}'::jsonb),
  ('ev_sc_btwo_1', 'tenant_sdiff_main', 'sc_btw_owner',       1, 'message.created', 'actor_sdiff_agent_online', 'msg_sc_btwo_1', '{}'::jsonb),
  -- Cross-tenant secret message + synthetic events referencing its id from main tenant rooms
  ('ev_other_secret_1', 'tenant_sdiff_other', 'room_other_tenant',      1, 'message.created', 'actor_sdiff_other',        'msg_other_secret',     '{}'::jsonb),
  ('ev_sc_leak_1',      'tenant_sdiff_main',  'sc_cross_tenant_leak',   1, 'message.created', 'actor_sdiff_agent_online', 'msg_other_secret',     '{}'::jsonb),
  ('ev_room_leak_1',    'tenant_sdiff_main',  'room_cross_tenant_leak', 1, 'message.created', 'actor_sdiff_agent_online', 'msg_other_secret',     '{}'::jsonb),
  -- Non-message.created (room.updated) events referenced by conversation messages via (room_id, room_seq) FK
  ('ev_sc_ru_1',        'tenant_sdiff_main',  'sc_room_updated_only',   1, 'room.updated',    'actor_sdiff_agent_online', 'sc_room_updated_only', '{}'::jsonb),
  ('ev_room_ru_1',      'tenant_sdiff_main',  'room_updated_only',      1, 'room.updated',    'actor_sdiff_agent_online', 'room_updated_only',    '{}'::jsonb);

INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, room_seq, card_context_message_id, created_at) VALUES
  ('msg_sc_run_1',     'tenant_sdiff_main', 'sc_running',       'actor_sdiff_owner',        'Prompt',       '[{"type":"text","text":"Prompt"}]'::jsonb,       'conversation',         1, NULL,          now() - interval '14 minutes'),
  ('msg_sc_run_2',     'tenant_sdiff_main', 'sc_running',       'actor_sdiff_agent_online', 'Reply',        '[{"type":"text","text":"Reply"}]'::jsonb,        'conversation',         2, NULL,          now() - interval '13 minutes'),
  ('msg_sc_run_3',     'tenant_sdiff_main', 'sc_running',       'actor_sdiff_owner',        'Followup own', '[{"type":"text","text":"Followup own"}]'::jsonb, 'conversation',         3, NULL,          now() - interval '12 minutes'),
  ('msg_sc_rep_1',     'tenant_sdiff_main', 'sc_replied',       'actor_sdiff_agent_online', 'Replied body', '[{"type":"text","text":"Replied body"}]'::jsonb, 'conversation',         1, NULL,          now() - interval '11 minutes'),
  ('msg_sc_qon_1',     'tenant_sdiff_main', 'sc_queued_online', 'actor_sdiff_agent_online', 'Queued msg',   '[{"type":"text","text":"Queued msg"}]'::jsonb,   'conversation',         1, NULL,          now() - interval '10 minutes'),
  ('msg_sc_fin_1',     'tenant_sdiff_main', 'sc_finished_only', 'actor_sdiff_agent_online', 'Fin read',     '[{"type":"text","text":"Fin read"}]'::jsonb,     'conversation',         1, NULL,          now() - interval '9 minutes'),
  ('msg_sc_fin_2',     'tenant_sdiff_main', 'sc_finished_only', 'actor_sdiff_agent_online', 'Fin unread',   '[{"type":"text","text":"Fin unread"}]'::jsonb,   'conversation',         2, NULL,          now() - interval '8 minutes'),
  ('msg_sc_fin_3',     'tenant_sdiff_main', 'sc_finished_only', 'actor_sdiff_agent_online', 'Fin notice',   '[{"type":"text","text":"Fin notice"}]'::jsonb,   'task_terminal_notice', 3, NULL,          now() - interval '7 minutes'),
  ('msg_sc_fin_4',     'tenant_sdiff_main', 'sc_finished_only', 'actor_sdiff_agent_online', 'Fin card',     '[{"type":"text","text":"Fin card"}]'::jsonb,     'conversation',         4, 'msg_sc_fin_2',now() - interval '6 minutes'),
  ('msg_sc_fin_unpub', 'tenant_sdiff_main', 'sc_finished_only', 'actor_sdiff_agent_online', 'Fin draft',    '[{"type":"text","text":"Fin draft"}]'::jsonb,    'conversation',         NULL, NULL,       now() - interval '5 minutes'),
  ('msg_sc_mut_1',     'tenant_sdiff_main', 'sc_muted',         'actor_sdiff_agent_online', 'Muted 1',      '[{"type":"text","text":"Muted 1"}]'::jsonb,      'conversation',         1, NULL,          now() - interval '4 minutes'),
  ('msg_sc_mut_2',     'tenant_sdiff_main', 'sc_muted',         'actor_sdiff_agent_online', 'Muted 2',      '[{"type":"text","text":"Muted 2"}]'::jsonb,      'conversation',         2, NULL,          now() - interval '3 minutes'),
  ('msg_sc_arc_1',     'tenant_sdiff_main', 'sc_archived',      'actor_sdiff_agent_online', 'Arch 1',       '[{"type":"text","text":"Arch 1"}]'::jsonb,       'conversation',         1, NULL,          now() - interval '2 minutes'),
  ('msg_sc_ep_1',      'tenant_sdiff_main', 'sc_ephemeral',     'actor_sdiff_agent_online', 'Eph 1',        '[{"type":"text","text":"Eph 1"}]'::jsonb,        'conversation',         1, NULL,          now() - interval '1 minute'),
  ('msg_sc_btwo_1',    'tenant_sdiff_main', 'sc_btw_owner',     'actor_sdiff_agent_online', 'BTW 1',        '[{"type":"text","text":"BTW 1"}]'::jsonb,        'conversation',         1, NULL,          now() - interval '30 seconds'),
  ('msg_other_secret', 'tenant_sdiff_other','room_other_tenant','actor_sdiff_other',        'TOP SECRET OTHER TENANT BODY', '[{"type":"text","text":"TOP SECRET OTHER TENANT BODY"}]'::jsonb, 'conversation', 1, NULL, now() - interval '20 seconds'),
  ('msg_sc_ru_1',      'tenant_sdiff_main', 'sc_room_updated_only', 'actor_sdiff_agent_online', 'SC non-message event', '[{"type":"text","text":"SC non-message event"}]'::jsonb, 'conversation', 1, NULL, now() - interval '15 seconds'),
  ('msg_room_ru_1',    'tenant_sdiff_main', 'room_updated_only',    'actor_sdiff_agent_online', 'Room non-message event', '[{"type":"text","text":"Room non-message event"}]'::jsonb, 'conversation', 1, NULL, now() - interval '10 seconds');

-- Execution contexts (meta + stale epoch + dual-identity human/agent context)
INSERT INTO agent_execution_contexts(context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, room_id, membership_epoch_id, room_kind) VALUES
  ('ctx_dm_off',     'tenant_sdiff_main', 'actor_sdiff_agent_offline', 'mgmt_sdiff_offline', 'meta', 'active', 'room_dm_offline',     'ep_ag_dm_off',  'direct'),
  ('ctx_dm_cld',     'tenant_sdiff_main', 'actor_sdiff_agent_cloud',   'mgmt_sdiff_cloud',   'meta', 'active', 'room_dm_cloud',       'ep_ag_dm_cld',  'direct'),
  ('ctx_grp_act',    'tenant_sdiff_main', 'actor_sdiff_agent_online',  'mgmt_sdiff_online',  'meta', 'active', 'room_group_active',   'ep_ag_grp_act', 'collaboration'),
  ('ctx_grp_mut',    'tenant_sdiff_main', 'actor_sdiff_agent_online',  'mgmt_sdiff_online',  'meta', 'active', 'room_group_muted',    'ep_ag_grp_mut', 'collaboration'),
  ('ctx_grp_dep',    'tenant_sdiff_main', 'actor_sdiff_agent_online',  'mgmt_sdiff_online',  'meta', 'active', 'room_group_departed', 'ep_ag_grp_dep', 'collaboration'),
  ('ctx_sc_run',     'tenant_sdiff_main', 'actor_sdiff_agent_online',  'mgmt_sdiff_online',  'meta', 'active', 'sc_running',          'ep_ag_sc_run',  'collaboration'),
  ('ctx_sc_rep',     'tenant_sdiff_main', 'actor_sdiff_agent_online',  'mgmt_sdiff_online',  'meta', 'active', 'sc_replied',          'ep_ag_sc_rep',  'collaboration'),
  ('ctx_sc_qon',     'tenant_sdiff_main', 'actor_sdiff_agent_online',  'mgmt_sdiff_online',  'meta', 'active', 'sc_queued_online',    'ep_ag_sc_qon',  'collaboration'),
  ('ctx_sc_qoff',    'tenant_sdiff_main', 'actor_sdiff_agent_offline', 'mgmt_sdiff_offline', 'meta', 'active', 'sc_queued_offline',   'ep_ag_sc_qoff', 'collaboration'),
  ('ctx_sc_qrem',    'tenant_sdiff_main', 'actor_sdiff_agent_removed', 'mgmt_sdiff_removed', 'meta', 'active', 'sc_queued_removed',   'ep_ag_sc_qrem', 'collaboration'),
  ('ctx_sc_fin',     'tenant_sdiff_main', 'actor_sdiff_agent_online',  'mgmt_sdiff_online',  'meta', 'active', 'sc_finished_only',    'ep_ag_sc_fin',  'collaboration'),
  ('ctx_sc_stale',   'tenant_sdiff_main', 'actor_sdiff_agent_online',  'mgmt_sdiff_online',  'meta', 'active', 'sc_stale_epoch',      'ep_stale_old',  'collaboration'),
  ('ctx_sc_null',    'tenant_sdiff_main', 'actor_sdiff_agent_online',  'mgmt_sdiff_online',  'meta', 'active', 'sc_null_status_room', 'ep_ag_sc_null', 'collaboration'),
  ('ctx_sc_btwo',    'tenant_sdiff_main', 'actor_sdiff_agent_online',  'mgmt_sdiff_online',  'meta', 'active', 'sc_btw_owner',        'ep_ag_sc_btwo', 'collaboration'),
  ('ctx_sc_btwp',    'tenant_sdiff_main', 'actor_sdiff_agent_online',  'mgmt_sdiff_online',  'meta', 'active', 'sc_btw_peer',         'ep_ag_sc_btwp', 'collaboration'),
  ('ctx_dual_fail',  'tenant_sdiff_main', 'actor_sdiff_owner',         'mgmt_sdiff_dual',    'meta', 'active', 'room_dual_identity_fail', 'ep_own_room_dual_identity_fail', 'collaboration');

-- Local runs covering running, replied, queued (online/offline/removed/cloud), finished, failed, dual-identity failed, dismissed, departed, stale epoch, null status room
INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id, visibility_kind, visibility_title) VALUES
  ('run_dm_off_run',  'ctx_dm_off',   'running',   NULL,                                                                          now() - interval '2 minutes', now() - interval '2 minutes', now() - interval '2 minutes', NULL,                        1, 'room_dm_offline',     'foreground', NULL),
  ('run_dm_cld_q',    'ctx_dm_cld',   'queued',    NULL,                                                                          now() - interval '2 minutes', now() - interval '2 minutes', NULL,                         NULL,                        1, 'room_dm_cloud',       'foreground', NULL),
  ('run_grp_act_fail','ctx_grp_act',  'failed',    '{"type":"failed","failure":{"code":"timeout"}}'::jsonb,                       now() - interval '5 minutes', now() - interval '4 minutes', now() - interval '5 minutes', now() - interval '4 minutes', 2, 'room_thread_listed',  'foreground', 'Thread failure'),
  ('run_grp_mut_fail','ctx_grp_mut',  'failed',    '{"type":"failed","failure":{"code":"timeout"}}'::jsonb,                       now() - interval '5 minutes', now() - interval '4 minutes', now() - interval '5 minutes', now() - interval '4 minutes', 1, 'room_group_muted',    'foreground', NULL),
  ('run_grp_dep_run', 'ctx_grp_dep',  'running',   NULL,                                                                          now() - interval '2 minutes', now() - interval '2 minutes', now() - interval '2 minutes', NULL,                        1, 'room_group_departed', 'foreground', NULL),
  ('run_sc_run',      'ctx_sc_run',   'running',   NULL,                                                                          now() - interval '2 minutes', now() - interval '2 minutes', now() - interval '2 minutes', NULL,                        1, 'sc_running',          'foreground', NULL),
  ('run_sc_rep',      'ctx_sc_rep',   'running',   NULL,                                                                          now() - interval '2 minutes', now() - interval '2 minutes', now() - interval '2 minutes', NULL,                        1, 'sc_replied',          'foreground', NULL),
  ('run_sc_qon',      'ctx_sc_qon',   'queued',    NULL,                                                                          now() - interval '2 minutes', now() - interval '2 minutes', NULL,                         NULL,                        1, 'sc_queued_online',    'foreground', NULL),
  ('run_sc_qoff',     'ctx_sc_qoff',  'queued',    NULL,                                                                          now() - interval '2 minutes', now() - interval '2 minutes', NULL,                         NULL,                        1, 'sc_queued_offline',   'foreground', NULL),
  ('run_sc_qrem',     'ctx_sc_qrem',  'queued',    NULL,                                                                          now() - interval '2 minutes', now() - interval '2 minutes', NULL,                         NULL,                        1, 'sc_queued_removed',   'foreground', NULL),
  ('run_sc_fin_ok',   'ctx_sc_fin',   'succeeded', '{"type":"succeeded"}'::jsonb,                                                 now() - interval '9 minutes', now() - interval '8 minutes', now() - interval '9 minutes', now() - interval '8 minutes', 1, 'sc_finished_only',    'foreground', NULL),
  ('run_sc_fin_fail', 'ctx_sc_fin',   'failed',    '{"type":"failed","failure":{"code":"rate_limited"}}'::jsonb,                  now() - interval '4 minutes', now() - interval '3 minutes', now() - interval '4 minutes', now() - interval '3 minutes', 1, 'sc_finished_only',    'foreground', NULL),
  ('run_sc_stale',    'ctx_sc_stale', 'running',   NULL,                                                                          now() - interval '2 minutes', now() - interval '2 minutes', now() - interval '2 minutes', NULL,                        1, 'sc_stale_epoch',      'foreground', NULL),
  ('run_sc_null',     'ctx_sc_null',  'running',   NULL,                                                                          now() - interval '2 minutes', now() - interval '2 minutes', now() - interval '2 minutes', NULL,                        1, NULL,                  'foreground', NULL),
  ('run_sc_btwo',     'ctx_sc_btwo',  'running',   NULL,                                                                          now() - interval '2 minutes', now() - interval '2 minutes', now() - interval '2 minutes', NULL,                        1, 'sc_btw_owner',        'foreground', NULL),
  ('run_sc_btwp',     'ctx_sc_btwp',  'running',   NULL,                                                                          now() - interval '2 minutes', now() - interval '2 minutes', now() - interval '2 minutes', NULL,                        1, 'sc_btw_peer',         'foreground', NULL),
  ('run_dual_fail',   'ctx_dual_fail','failed',    '{"type":"failed","failure":{"code":"dual_identity"}}'::jsonb,                 now() - interval '4 minutes', now() - interval '3 minutes', now() - interval '4 minutes', now() - interval '3 minutes', 1, 'room_dual_identity_fail', 'foreground', NULL);

-- Mark run_sc_rep as replied via presentation.output_created (continues=false)
-- and add activity summary events for failed run_grp_act_fail
INSERT INTO agent_runtime_status_events(local_run_id, event_ordinal, command_id, event_type, payload, segment_id) VALUES
  ('run_sc_rep',       1, 'cmd_rep_1',  'presentation.output_created', '{"continues":false}'::jsonb, 'seg_1'),
  ('run_grp_act_fail', 1, 'cmd_fail_1', 'activity.started',            '{"title":"Checking build logs"}'::jsonb, 'seg_1');

-- Dismiss run_sc_fin_fail for owner (peer should still see it)
INSERT INTO human_dismissed_failed_runs(tenant_id, actor_id, run_id, room_id) VALUES
  ('tenant_sdiff_main', 'actor_sdiff_owner', 'run_sc_fin_fail', 'sc_finished_only');

-- Work items: running task (origin on thread -> lights parent room_group_active), waiting_for_approval task (voice live), quiet task, work-bound room
INSERT INTO work_items(
  id, tenant_id, number, kind, title, priority, state, resolution,
  created_by_actor_id, updated_by_actor_id, created_at, updated_at,
  quiet, task_execution_generation, task_execution_status, task_execution_revision,
  task_desired_control, task_control_revision, task_control_settled_revision,
  task_execution_updated_at, task_next_reconcile_at, task_lease_generation
) VALUES
  ('wi_run_thread', 'tenant_sdiff_main', 1, 'task', 'Thread BG Task',   'medium', 'in_progress', NULL, 'actor_sdiff_owner', 'actor_sdiff_owner', now() - interval '15 minutes', now() - interval '1 minute', false, 1, 'running',              1, 'run', 0, 0, now() - interval '15 minutes', now(), 0),
  ('wi_wait_live',  'tenant_sdiff_main', 2, 'task', 'Voice Live Task',  'medium', 'waiting',     NULL, 'actor_sdiff_owner', 'actor_sdiff_owner', now() - interval '14 minutes', now() - interval '1 minute', false, 1, 'waiting_for_approval', 1, 'run', 0, 0, now() - interval '14 minutes', now(), 0),
  ('wi_quiet',      'tenant_sdiff_main', 3, 'task', 'Quiet BG Task',    'medium', 'in_progress', NULL, 'actor_sdiff_owner', 'actor_sdiff_owner', now() - interval '13 minutes', now() - interval '1 minute', true,  1, 'running',              1, 'run', 0, 0, now() - interval '13 minutes', now(), 0),
  ('wi_bound',      'tenant_sdiff_main', 4, 'task', 'Work Bound Item',  'medium', 'in_progress', NULL, 'actor_sdiff_owner', 'actor_sdiff_owner', now() - interval '12 minutes', now() - interval '1 minute', false, 1, 'running',              1, 'run', 0, 0, now() - interval '12 minutes', now(), 0),
  ('wi_off_alt',    'tenant_sdiff_main', 5, 'task', 'Offline AlterEgo', 'medium', 'in_progress', NULL, 'actor_sdiff_owner', 'actor_sdiff_owner', now() - interval '11 minutes', now() - interval '1 minute', false, 1, 'running',              1, 'run', 0, 0, now() - interval '11 minutes', now(), 0);

INSERT INTO task_execution_generations(task_id, tenant_id, generation, result_agent_actor_id, spec, spec_hash, created_at) VALUES
  ('wi_run_thread', 'tenant_sdiff_main', 1, 'actor_sdiff_agent_online',  '{"prompt":"thread"}'::jsonb, decode(lpad(to_hex(1), 64, '0'), 'hex'), now() - interval '15 minutes'),
  ('wi_wait_live',  'tenant_sdiff_main', 1, 'actor_sdiff_agent_online',  '{"prompt":"live"}'::jsonb,   decode(lpad(to_hex(2), 64, '0'), 'hex'), now() - interval '14 minutes'),
  ('wi_quiet',      'tenant_sdiff_main', 1, 'actor_sdiff_agent_online',  '{"prompt":"quiet"}'::jsonb,  decode(lpad(to_hex(3), 64, '0'), 'hex'), now() - interval '13 minutes'),
  ('wi_bound',      'tenant_sdiff_main', 1, 'actor_sdiff_agent_online',  '{"prompt":"bound"}'::jsonb,  decode(lpad(to_hex(4), 64, '0'), 'hex'), now() - interval '12 minutes'),
  ('wi_off_alt',    'tenant_sdiff_main', 1, 'actor_sdiff_agent_offline', '{"prompt":"off"}'::jsonb,    decode(lpad(to_hex(5), 64, '0'), 'hex'), now() - interval '11 minutes');

INSERT INTO task_execution_participants(task_id, tenant_id, generation, actor_id, agent_management_id, execution_context_ref) VALUES
  ('wi_run_thread', 'tenant_sdiff_main', 1, 'actor_sdiff_agent_online',  'mgmt_sdiff_online',  '{}'::jsonb),
  ('wi_wait_live',  'tenant_sdiff_main', 1, 'actor_sdiff_agent_online',  'mgmt_sdiff_online',  '{}'::jsonb),
  ('wi_quiet',      'tenant_sdiff_main', 1, 'actor_sdiff_agent_online',  'mgmt_sdiff_online',  '{}'::jsonb),
  ('wi_bound',      'tenant_sdiff_main', 1, 'actor_sdiff_agent_online',  'mgmt_sdiff_online',  '{}'::jsonb),
  ('wi_off_alt',    'tenant_sdiff_main', 1, 'actor_sdiff_agent_offline', 'mgmt_sdiff_offline', '{}'::jsonb);

INSERT INTO work_item_room_links(work_item_id, tenant_id, room_id, link_type, linked_by_actor_id) VALUES
  ('wi_run_thread', 'tenant_sdiff_main', 'room_thread_listed', 'origin', 'actor_sdiff_owner'),
  ('wi_quiet',      'tenant_sdiff_main', 'room_dm_online',     'origin', 'actor_sdiff_owner'),
  ('wi_bound',      'tenant_sdiff_main', 'room_work_bound',    'work',   'actor_sdiff_owner'),
  ('wi_bound',      'tenant_sdiff_main', 'sc_running',         'origin', 'actor_sdiff_owner'),
  ('wi_off_alt',    'tenant_sdiff_main', 'room_group_empty',   'origin', 'actor_sdiff_owner');

INSERT INTO voice_live_tasks(work_item_id, room_id, owner_actor_id, home_room_id, ordinal, goal, surface) VALUES
  ('wi_wait_live', 'room_dm_online', 'actor_sdiff_owner', 'room_dm_online', 1, 'Wait voice live', 'desktop');

-- Alter-ego context & running run for wi_off_alt (keeps offline-computer task active!) and progress event for wi_run_thread
INSERT INTO agent_execution_contexts(context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, task_id) VALUES
  ('ctx_ae_thread',  'tenant_sdiff_main', 'actor_sdiff_agent_online',  'mgmt_sdiff_online',  'alter_ego', 'active', 'wi_run_thread'),
  ('ctx_ae_off_alt', 'tenant_sdiff_main', 'actor_sdiff_agent_offline', 'mgmt_sdiff_offline', 'alter_ego', 'active', 'wi_off_alt');

INSERT INTO agent_local_runs(run_id, context_key, status, created_at, updated_at, started_at, attempt_count) VALUES
  ('run_ae_thread',  'ctx_ae_thread',  'running', now() - interval '10 minutes', now() - interval '1 minute', now() - interval '10 minutes', 1),
  ('run_ae_off_alt', 'ctx_ae_off_alt', 'running', now() - interval '9 minutes',  now() - interval '1 minute', now() - interval '9 minutes',  1);

INSERT INTO agent_runtime_status_events(local_run_id, event_ordinal, command_id, event_type, payload, segment_id) VALUES
  ('run_ae_thread', 1, 'cmd_ae_1', 'plan.updated', '{"steps":[{"content":"Step A","status":"done"},{"content":"Running integration suite","status":"in_progress"}]}'::jsonb, 'seg_ae_1');

ALTER TABLE room_events ENABLE TRIGGER USER;
COMMIT;
ANALYZE;
`
	if _, err := pool.Exec(ctx, seedSQL); err != nil {
		t.Fatalf("seed differential dataset: %v", err)
	}
}

func scanDirectSideChatRows(ctx context.Context, pool *pgxpool.Pool, sql string, args ...any) ([]store.ListSideChatsForDirectRoomRow, error) {
	rows, err := pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := make([]store.ListSideChatsForDirectRoomRow, 0)
	for rows.Next() {
		var i store.ListSideChatsForDirectRoomRow
		if err := rows.Scan(
			&i.ID, &i.TenantID, &i.SideChatOfRoomID, &i.SideChatKind, &i.MemoryExcluded,
			&i.MuteNotifications, &i.Title, &i.ForkedFromMessageID, &i.BoundWorkItemID,
			&i.QuickAskEphemeral, &i.ReasoningEffortOverride, &i.SubsessionOrigin,
			&i.CreatedAt, &i.UpdatedAt, &i.ArchivedAt, &i.IsRunning, &i.UnreadMessageCount,
			&i.LatestMessagePresent, &i.LatestMessageID, &i.LatestMessageRoomSeq,
			&i.LatestMessageRawMessage, &i.LatestMessageCreatedAt, &i.LatestMessageAuthorID,
			&i.LatestMessageAuthorKind, &i.LatestMessageAuthorDisplayName,
		); err != nil {
			return nil, err
		}
		items = append(items, i)
	}
	return items, rows.Err()
}

func scanTenantSideChatRows(ctx context.Context, pool *pgxpool.Pool, sql string, args ...any) ([]store.ListSideChatsForTenantAccountRow, error) {
	rows, err := pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := make([]store.ListSideChatsForTenantAccountRow, 0)
	for rows.Next() {
		var i store.ListSideChatsForTenantAccountRow
		if err := rows.Scan(
			&i.ID, &i.TenantID, &i.SideChatOfRoomID, &i.SideChatKind, &i.MemoryExcluded,
			&i.MuteNotifications, &i.Title, &i.ForkedFromMessageID, &i.BoundWorkItemID,
			&i.QuickAskEphemeral, &i.ReasoningEffortOverride, &i.SubsessionOrigin,
			&i.CreatedAt, &i.UpdatedAt, &i.ArchivedAt, &i.IsRunning, &i.UnreadMessageCount,
			&i.LatestMessagePresent, &i.LatestMessageID, &i.LatestMessageRoomSeq,
			&i.LatestMessageRawMessage, &i.LatestMessageCreatedAt, &i.LatestMessageAuthorID,
			&i.LatestMessageAuthorKind, &i.LatestMessageAuthorDisplayName,
		); err != nil {
			return nil, err
		}
		items = append(items, i)
	}
	return items, rows.Err()
}

func scanSideChatSummaryRow(ctx context.Context, pool *pgxpool.Pool, sql string, args ...any) (store.GetSideChatSummaryForAccountRow, error) {
	var i store.GetSideChatSummaryForAccountRow
	err := pool.QueryRow(ctx, sql, args...).Scan(
		&i.ID, &i.TenantID, &i.SideChatOfRoomID, &i.SideChatKind, &i.MemoryExcluded,
		&i.MuteNotifications, &i.Title, &i.ForkedFromMessageID, &i.BoundWorkItemID,
		&i.QuickAskEphemeral, &i.ReasoningEffortOverride, &i.SubsessionOrigin,
		&i.CreatedAt, &i.UpdatedAt, &i.ArchivedAt, &i.IsRunning, &i.UnreadMessageCount,
		&i.LatestMessagePresent, &i.LatestMessageID, &i.LatestMessageRoomSeq,
		&i.LatestMessageRawMessage, &i.LatestMessageCreatedAt, &i.LatestMessageAuthorID,
		&i.LatestMessageAuthorKind, &i.LatestMessageAuthorDisplayName,
	)
	return i, err
}

func scanListRoomsRows(ctx context.Context, pool *pgxpool.Pool, sql string, args ...any) ([]store.ListRoomsForTenantAccountRow, error) {
	rows, err := pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := make([]store.ListRoomsForTenantAccountRow, 0)
	for rows.Next() {
		var i store.ListRoomsForTenantAccountRow
		if err := rows.Scan(
			&i.ID, &i.TenantID, &i.Name, &i.Description, &i.CreatedByActorID,
			&i.NextRoomSeq, &i.CreatedAt, &i.UpdatedAt, &i.CallerActorID, &i.HasLeft,
			&i.ReadThroughRoomSeq, &i.UnreadMessageCount, &i.UnreadMentionCount,
			&i.LatestMessagePresent, &i.LatestMessageID, &i.LatestMessageRoomSeq,
			&i.LatestMessageRawMessage, &i.LatestMessageCreatedAt, &i.LatestMessageAuthorID,
			&i.LatestMessageAuthorKind, &i.LatestMessageAuthorDisplayName, &i.IsDirect,
			&i.DirectPeerID, &i.DirectPeerKind, &i.DirectPeerDisplayName,
			&i.DirectPeerActive, &i.DirectPeerArchived, &i.IsThread, &i.ParentRoomID,
			&i.RootMessageID, &i.ChannelKind, &i.PinnedAt, &i.ArchivedAt,
			&i.MemberPreviewIds, &i.MemberPreviewKinds, &i.MemberPreviewNames,
		); err != nil {
			return nil, err
		}
		items = append(items, i)
	}
	return items, rows.Err()
}

func scanRunningRoomIDs(ctx context.Context, pool *pgxpool.Pool, sql string, args ...any) ([]string, error) {
	rows, err := pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := make([]string, 0)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		items = append(items, id)
	}
	return items, rows.Err()
}

func scanFailedRoomRuns(ctx context.Context, pool *pgxpool.Pool, sql string, args ...any) ([]store.ListFailedRoomRunsForTenantAccountRow, error) {
	rows, err := pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := make([]store.ListFailedRoomRunsForTenantAccountRow, 0)
	for rows.Next() {
		var i store.ListFailedRoomRunsForTenantAccountRow
		if err := rows.Scan(
			&i.RoomID, &i.RunID, &i.StatusRoomID, &i.StatusRoomName, &i.AgentActorID,
			&i.AgentDisplayName, &i.FailedAt, &i.AttemptCount, &i.EventOrdinal,
			&i.VisibilityKind, &i.VisibilityTitle, &i.Terminal, &i.LatestActivity,
		); err != nil {
			return nil, err
		}
		if i.FailedAt.Valid {
			i.FailedAt.Time = i.FailedAt.Time.UTC()
		}
		items = append(items, i)
	}
	return items, rows.Err()
}

func scanTenantRunningTasks(ctx context.Context, pool *pgxpool.Pool, sql string, args ...any) ([]store.ListTenantRunningTasksRow, error) {
	rows, err := pool.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := make([]store.ListTenantRunningTasksRow, 0)
	for rows.Next() {
		var i store.ListTenantRunningTasksRow
		if err := rows.Scan(
			&i.TaskID, &i.WorkItemID, &i.Title, &i.OriginRoomID, &i.AssigneeAgentID,
			&i.AssigneeName, &i.AssigneeRoomID, &i.StartedAt, &i.LatestSummary,
			&i.Status, &i.Quiet,
		); err != nil {
			return nil, err
		}
		if i.StartedAt.Valid {
			i.StartedAt.Time = i.StartedAt.Time.UTC()
		}
		items = append(items, i)
	}
	return items, rows.Err()
}

// TestSidebarHotPathDifferentialSemanticParity runs the exact pre-optimization
// baseline SQL alongside the live sqlc queries across all sidebar hot-path
// queries and asserts row-for-row, field-for-field semantic parity.
func TestSidebarHotPathDifferentialSemanticParity(t *testing.T) {
	allowParallelIntegrationTest(t)
	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(t.Context(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	seedSidebarDifferentialDataset(t, pool)

	ctx := t.Context()
	queries := store.New(pool)
	collabSvc := collaboration.New(pool, nil, nil, nil, []byte("01234567890123456789012345678901"), slog.New(slog.DiscardHandler))

	// 1. ListSideChatsForDirectRoom across parents, accounts, kinds, archived, ephemeral filters
	directCases := []store.ListSideChatsForDirectRoomParams{
		{AccountID: sdiffOwnerAcctID, ParentRoomID: "room_dm_online", SideChatKind: "", IncludeArchived: false, EphemeralFilter: "exclude"},
		{AccountID: sdiffOwnerAcctID, ParentRoomID: "room_dm_online", SideChatKind: "", IncludeArchived: true, EphemeralFilter: "include"},
		{AccountID: sdiffOwnerAcctID, ParentRoomID: "room_dm_online", SideChatKind: "standard", IncludeArchived: false, EphemeralFilter: "only"},
		{AccountID: sdiffOwnerAcctID, ParentRoomID: "room_group_active", SideChatKind: "", IncludeArchived: false, EphemeralFilter: "exclude"},
		{AccountID: sdiffOwnerAcctID, ParentRoomID: "room_group_active", SideChatKind: "btw", IncludeArchived: false, EphemeralFilter: "include"},
		{AccountID: sdiffPeerAcctID, ParentRoomID: "room_group_active", SideChatKind: "", IncludeArchived: false, EphemeralFilter: "include"},
		{AccountID: sdiffPeerAcctID, ParentRoomID: "room_dm_online", SideChatKind: "", IncludeArchived: true, EphemeralFilter: "include"},
	}
	for _, p := range directCases {
		oldRows, err := scanDirectSideChatRows(ctx, pool, baselineSidebarSQL["ListSideChatsForDirectRoom"],
			p.AccountID, p.ParentRoomID, p.SideChatKind, p.IncludeArchived, p.EphemeralFilter)
		if err != nil {
			t.Fatalf("baseline ListSideChatsForDirectRoom(%+v): %v", p, err)
		}
		newRows, err := queries.ListSideChatsForDirectRoom(ctx, p)
		if err != nil {
			t.Fatalf("new ListSideChatsForDirectRoom(%+v): %v", p, err)
		}
		if !reflect.DeepEqual(oldRows, newRows) {
			t.Fatalf("ListSideChatsForDirectRoom parity mismatch for %+v:\nOLD (%d): %+v\nNEW (%d): %+v",
				p, len(oldRows), oldRows, len(newRows), newRows)
		}
	}

	// Verify specific domain invariants on room_dm_online side chats
	dmSideChats, err := queries.ListSideChatsForDirectRoom(ctx, store.ListSideChatsForDirectRoomParams{
		AccountID: sdiffOwnerAcctID, ParentRoomID: "room_dm_online", SideChatKind: "", IncludeArchived: true, EphemeralFilter: "include",
	})
	if err != nil {
		t.Fatal(err)
	}
	scByID := make(map[string]store.ListSideChatsForDirectRoomRow, len(dmSideChats))
	for _, r := range dmSideChats {
		scByID[r.ID] = r
	}
	if !scByID["sc_running"].IsRunning || scByID["sc_running"].UnreadMessageCount != 1 || scByID["sc_running"].SubsessionOrigin != "agent_spawned" || scByID["sc_running"].BoundWorkItemID != "wi_bound" {
		t.Fatalf("sc_running unexpected fields: %+v", scByID["sc_running"])
	}
	if scByID["sc_replied"].IsRunning {
		t.Fatalf("sc_replied must not be running after presentation.output_created: %+v", scByID["sc_replied"])
	}
	if !scByID["sc_queued_online"].IsRunning || scByID["sc_queued_online"].UnreadMessageCount != 0 {
		t.Fatalf("sc_queued_online unexpected fields: %+v", scByID["sc_queued_online"])
	}
	for _, idleID := range []string{"sc_queued_offline", "sc_queued_removed", "sc_finished_only", "sc_stale_epoch", "sc_null_status_room"} {
		if scByID[idleID].IsRunning {
			t.Fatalf("%s must have is_running=false, got %+v", idleID, scByID[idleID])
		}
	}
	if scByID["sc_finished_only"].UnreadMessageCount != 2 || scByID["sc_finished_only"].LatestMessageID != "msg_sc_fin_2" {
		t.Fatalf("sc_finished_only unread/latest mismatch (must exclude task_terminal_notice, unpublished, and card_context from latest): %+v", scByID["sc_finished_only"])
	}
	if scByID["sc_empty"].LatestMessagePresent || scByID["sc_empty"].UnreadMessageCount != 0 {
		t.Fatalf("sc_empty unexpected fields: %+v", scByID["sc_empty"])
	}
	if scByID["sc_muted"].UnreadMessageCount != 0 {
		t.Fatalf("sc_muted must suppress unread_message_count, got %d", scByID["sc_muted"].UnreadMessageCount)
	}
	if scByID["sc_cross_tenant_leak"].LatestMessagePresent || scByID["sc_cross_tenant_leak"].LatestMessageRawMessage != "" || scByID["sc_cross_tenant_leak"].LatestMessageAuthorID != "" || scByID["sc_cross_tenant_leak"].UnreadMessageCount != 0 {
		t.Fatalf("sc_cross_tenant_leak leaked cross-tenant message: %+v", scByID["sc_cross_tenant_leak"])
	}
	if scByID["sc_room_updated_only"].LatestMessagePresent || scByID["sc_room_updated_only"].UnreadMessageCount != 0 {
		t.Fatalf("sc_room_updated_only must ignore room.updated event for latest/unread: %+v", scByID["sc_room_updated_only"])
	}

	// 2. ListSideChatsForTenantAccount across filters, accounts, and cross-tenant
	tenantSCCases := []store.ListSideChatsForTenantAccountParams{
		{AccountID: sdiffOwnerAcctID, TenantID: sdiffTenantID, IncludeArchived: false, EphemeralFilter: "exclude"},
		{AccountID: sdiffOwnerAcctID, TenantID: sdiffTenantID, IncludeArchived: true, EphemeralFilter: "include"},
		{AccountID: sdiffOwnerAcctID, TenantID: sdiffTenantID, IncludeArchived: false, EphemeralFilter: "only"},
		{AccountID: sdiffPeerAcctID, TenantID: sdiffTenantID, IncludeArchived: true, EphemeralFilter: "include"},
		{AccountID: sdiffOwnerAcctID, TenantID: sdiffOtherTenantID, IncludeArchived: true, EphemeralFilter: "include"},
	}
	for _, p := range tenantSCCases {
		oldRows, err := scanTenantSideChatRows(ctx, pool, baselineSidebarSQL["ListSideChatsForTenantAccount"],
			p.AccountID, p.TenantID, p.IncludeArchived, p.EphemeralFilter)
		if err != nil {
			t.Fatalf("baseline ListSideChatsForTenantAccount(%+v): %v", p, err)
		}
		newRows, err := queries.ListSideChatsForTenantAccount(ctx, p)
		if err != nil {
			t.Fatalf("new ListSideChatsForTenantAccount(%+v): %v", p, err)
		}
		// Normalize muted rows in baseline SQL to match the service-layer and
		// sibling-query mute_notifications contract (sc.mute_notifications -> 0).
		for idx := range oldRows {
			if oldRows[idx].MuteNotifications {
				oldRows[idx].UnreadMessageCount = 0
			}
		}
		if !reflect.DeepEqual(oldRows, newRows) {
			t.Fatalf("ListSideChatsForTenantAccount parity mismatch for %+v:\nOLD (%d): %+v\nNEW (%d): %+v",
				p, len(oldRows), oldRows, len(newRows), newRows)
		}
	}
	// Verify Service.ListTenantSideChats API surface agrees on sc_muted -> 0
	svcSideChats, err := collabSvc.ListTenantSideChats(ctx, sdiffOwnerAcctID, sdiffTenantID, false, "exclude")
	if err != nil {
		t.Fatalf("Service.ListTenantSideChats: %v", err)
	}
	foundMuted := false
	for _, item := range svcSideChats.Items {
		if item.Id == "sc_muted" {
			foundMuted = true
			if item.UnreadMessageCount != 0 {
				t.Fatalf("Service.ListTenantSideChats sc_muted unread = %d, want 0", item.UnreadMessageCount)
			}
		}
	}
	if !foundMuted {
		t.Fatalf("Service.ListTenantSideChats missing sc_muted")
	}
	// Verify tenant side-chat list also blocks cross-tenant leak and room.updated unread inflation
	tenantSCRows, err := queries.ListSideChatsForTenantAccount(ctx, store.ListSideChatsForTenantAccountParams{
		AccountID: sdiffOwnerAcctID, TenantID: sdiffTenantID, IncludeArchived: true, EphemeralFilter: "include",
	})
	if err != nil {
		t.Fatal(err)
	}
	tenantSCByID := make(map[string]store.ListSideChatsForTenantAccountRow, len(tenantSCRows))
	for _, r := range tenantSCRows {
		tenantSCByID[r.ID] = r
	}
	if tenantSCByID["sc_cross_tenant_leak"].LatestMessagePresent || tenantSCByID["sc_cross_tenant_leak"].LatestMessageRawMessage != "" || tenantSCByID["sc_cross_tenant_leak"].LatestMessageAuthorID != "" || tenantSCByID["sc_cross_tenant_leak"].UnreadMessageCount != 0 {
		t.Fatalf("ListSideChatsForTenantAccount leaked cross-tenant message: %+v", tenantSCByID["sc_cross_tenant_leak"])
	}
	if tenantSCByID["sc_room_updated_only"].LatestMessagePresent || tenantSCByID["sc_room_updated_only"].UnreadMessageCount != 0 {
		t.Fatalf("ListSideChatsForTenantAccount must ignore room.updated event: %+v", tenantSCByID["sc_room_updated_only"])
	}

	// 3. GetSideChatSummaryForAccount across all states + unauthorized /btw + adversarial rows
	getCases := []store.GetSideChatSummaryForAccountParams{
		{AccountID: sdiffOwnerAcctID, SideChatID: "sc_running", ParentRoomID: "room_dm_online"},
		{AccountID: sdiffOwnerAcctID, SideChatID: "sc_replied", ParentRoomID: "room_dm_online"},
		{AccountID: sdiffOwnerAcctID, SideChatID: "sc_queued_online", ParentRoomID: "room_dm_online"},
		{AccountID: sdiffOwnerAcctID, SideChatID: "sc_queued_offline", ParentRoomID: "room_dm_online"},
		{AccountID: sdiffOwnerAcctID, SideChatID: "sc_queued_removed", ParentRoomID: "room_dm_online"},
		{AccountID: sdiffOwnerAcctID, SideChatID: "sc_finished_only", ParentRoomID: "room_dm_online"},
		{AccountID: sdiffOwnerAcctID, SideChatID: "sc_stale_epoch", ParentRoomID: "room_dm_online"},
		{AccountID: sdiffOwnerAcctID, SideChatID: "sc_null_status_room", ParentRoomID: "room_dm_online"},
		{AccountID: sdiffOwnerAcctID, SideChatID: "sc_muted", ParentRoomID: "room_dm_online"},
		{AccountID: sdiffOwnerAcctID, SideChatID: "sc_empty", ParentRoomID: "room_dm_online"},
		{AccountID: sdiffOwnerAcctID, SideChatID: "sc_cross_tenant_leak", ParentRoomID: "room_dm_online"},
		{AccountID: sdiffOwnerAcctID, SideChatID: "sc_room_updated_only", ParentRoomID: "room_dm_online"},
		{AccountID: sdiffOwnerAcctID, SideChatID: "sc_btw_owner", ParentRoomID: "room_group_active"},
		{AccountID: sdiffPeerAcctID, SideChatID: "sc_btw_owner", ParentRoomID: "room_group_active"},
		{AccountID: sdiffPeerAcctID, SideChatID: "sc_btw_peer", ParentRoomID: "room_group_active"},
	}
	for _, p := range getCases {
		oldRow, oldErr := scanSideChatSummaryRow(ctx, pool, baselineSidebarSQL["GetSideChatSummaryForAccount"],
			p.AccountID, p.SideChatID, p.ParentRoomID)
		newRow, newErr := queries.GetSideChatSummaryForAccount(ctx, p)
		if errors.Is(oldErr, pgx.ErrNoRows) != errors.Is(newErr, pgx.ErrNoRows) {
			t.Fatalf("GetSideChatSummaryForAccount(%+v) ErrNoRows mismatch: old=%v new=%v", p, oldErr, newErr)
		}
		if oldErr != nil && !errors.Is(oldErr, pgx.ErrNoRows) {
			t.Fatalf("baseline GetSideChatSummaryForAccount(%+v): %v", p, oldErr)
		}
		if newErr != nil && !errors.Is(newErr, pgx.ErrNoRows) {
			t.Fatalf("new GetSideChatSummaryForAccount(%+v): %v", p, newErr)
		}
		if oldErr == nil && !reflect.DeepEqual(oldRow, newRow) {
			t.Fatalf("GetSideChatSummaryForAccount(%+v) mismatch:\nOLD: %+v\nNEW: %+v", p, oldRow, newRow)
		}
	}

	// 4. ListRoomsForTenantAccount across owner, cursor pagination, peer, cross-tenant
	roomCases := []store.ListRoomsForTenantAccountParams{
		{AccountID: sdiffOwnerAcctID, TenantID: sdiffTenantID, Cursor: "", PageLimit: 200},
		{AccountID: sdiffOwnerAcctID, TenantID: sdiffTenantID, Cursor: "room_dm_cloud", PageLimit: 3},
		{AccountID: sdiffPeerAcctID, TenantID: sdiffTenantID, Cursor: "", PageLimit: 200},
		{AccountID: sdiffOwnerAcctID, TenantID: sdiffOtherTenantID, Cursor: "", PageLimit: 200},
	}
	for _, p := range roomCases {
		oldRows, err := scanListRoomsRows(ctx, pool, baselineSidebarSQL["ListRoomsForTenantAccount"],
			p.AccountID, p.TenantID, p.Cursor, p.PageLimit)
		if err != nil {
			t.Fatalf("baseline ListRoomsForTenantAccount(%+v): %v", p, err)
		}
		newRows, err := queries.ListRoomsForTenantAccount(ctx, p)
		if err != nil {
			t.Fatalf("new ListRoomsForTenantAccount(%+v): %v", p, err)
		}
		if !reflect.DeepEqual(oldRows, newRows) {
			t.Fatalf("ListRoomsForTenantAccount parity mismatch for %+v:\nOLD (%d): %+v\nNEW (%d): %+v",
				p, len(oldRows), oldRows, len(newRows), newRows)
		}
	}
	// Spot-check critical ListRoomsForTenantAccount semantics
	ownerRooms, err := queries.ListRoomsForTenantAccount(ctx, store.ListRoomsForTenantAccountParams{
		AccountID: sdiffOwnerAcctID, TenantID: sdiffTenantID, Cursor: "", PageLimit: 200,
	})
	if err != nil {
		t.Fatal(err)
	}
	roomByID := make(map[string]store.ListRoomsForTenantAccountRow, len(ownerRooms))
	for _, r := range ownerRooms {
		roomByID[r.ID] = r
	}
	if roomByID["room_dm_online"].UnreadMessageCount != 2 || roomByID["room_dm_online"].UnreadMentionCount != 2 || roomByID["room_dm_online"].LatestMessageID != "msg_dm_on_3" {
		t.Fatalf("room_dm_online unread/mention/latest mismatch: %+v", roomByID["room_dm_online"])
	}
	if !roomByID["room_group_departed"].HasLeft || roomByID["room_group_departed"].UnreadMessageCount != 0 || roomByID["room_group_departed"].NextRoomSeq != 2 || roomByID["room_group_departed"].LatestMessageID != "msg_grp_dep_2" {
		t.Fatalf("room_group_departed freeze semantics mismatch: %+v", roomByID["room_group_departed"])
	}
	if len(roomByID["room_group_active"].MemberPreviewIds) != 9 {
		t.Fatalf("room_group_active member_preview cap = %d, want 9", len(roomByID["room_group_active"].MemberPreviewIds))
	}
	if _, found := roomByID["room_work_bound"]; found {
		t.Fatalf("room_work_bound must be excluded from ListRoomsForTenantAccount")
	}
	if roomByID["room_cross_tenant_leak"].LatestMessagePresent || roomByID["room_cross_tenant_leak"].LatestMessageRawMessage != "" || roomByID["room_cross_tenant_leak"].LatestMessageAuthorID != "" || roomByID["room_cross_tenant_leak"].UnreadMessageCount != 0 {
		t.Fatalf("room_cross_tenant_leak leaked cross-tenant message: %+v", roomByID["room_cross_tenant_leak"])
	}
	if roomByID["room_updated_only"].LatestMessagePresent || roomByID["room_updated_only"].UnreadMessageCount != 0 {
		t.Fatalf("room_updated_only must ignore room.updated event for latest/unread: %+v", roomByID["room_updated_only"])
	}

	// 5. ListRunningRoomIDsForTenantAccount, ListFailedRoomRunsForTenantAccount, ListTenantRunningTasks parity
	// against verbatim merge-base SQL with original parameter ordering.
	for _, acct := range []struct {
		accountID string
		tenantID  string
	}{
		{sdiffOwnerAcctID, sdiffTenantID},
		{sdiffPeerAcctID, sdiffTenantID},
		{sdiffOwnerAcctID, sdiffOtherTenantID},
	} {
		oldRunning, err := scanRunningRoomIDs(ctx, pool, baselineSidebarSQL["ListRunningRoomIDsForTenantAccount"], acct.accountID, acct.tenantID)
		if err != nil {
			t.Fatalf("baseline running (%+v): %v", acct, err)
		}
		newRunning, err := queries.ListRunningRoomIDsForTenantAccount(ctx, store.ListRunningRoomIDsForTenantAccountParams{
			AccountID: acct.accountID, TenantID: acct.tenantID,
		})
		if err != nil {
			t.Fatalf("new running (%+v): %v", acct, err)
		}
		if !slices.Equal(oldRunning, newRunning) {
			t.Fatalf("ListRunningRoomIDsForTenantAccount(%+v) mismatch: old=%v new=%v", acct, oldRunning, newRunning)
		}

		oldFailed, err := scanFailedRoomRuns(ctx, pool, baselineSidebarSQL["ListFailedRoomRunsForTenantAccount"], acct.accountID, acct.tenantID)
		if err != nil {
			t.Fatalf("baseline failed (%+v): %v", acct, err)
		}
		newFailed, err := queries.ListFailedRoomRunsForTenantAccount(ctx, store.ListFailedRoomRunsForTenantAccountParams{
			AccountID: acct.accountID, TenantID: acct.tenantID,
		})
		if err != nil {
			t.Fatalf("new failed (%+v): %v", acct, err)
		}
		for i := range newFailed {
			if newFailed[i].FailedAt.Valid {
				newFailed[i].FailedAt.Time = newFailed[i].FailedAt.Time.UTC()
			}
		}
		if !reflect.DeepEqual(oldFailed, newFailed) {
			t.Fatalf("ListFailedRoomRunsForTenantAccount(%+v) mismatch:\nOLD: %+v\nNEW: %+v", acct, oldFailed, newFailed)
		}
		if acct.accountID == sdiffOwnerAcctID && acct.tenantID == sdiffTenantID {
			foundDualIdentity := false
			for _, f := range newFailed {
				if f.RoomID == "room_dual_identity_fail" && f.RunID == "run_dual_fail" {
					foundDualIdentity = true
					break
				}
			}
			if !foundDualIdentity {
				t.Fatalf("ListFailedRoomRunsForTenantAccount dropped dual-identity failed run room_dual_identity_fail: %+v", newFailed)
			}
		}

		// Baseline ListTenantRunningTasks uses ($1=tenant_id, $2=account_id).
		oldTasks, err := scanTenantRunningTasks(ctx, pool, baselineSidebarSQL["ListTenantRunningTasks"], acct.tenantID, acct.accountID)
		if err != nil {
			t.Fatalf("baseline tasks (%+v): %v", acct, err)
		}
		newTasks, err := queries.ListTenantRunningTasks(ctx, store.ListTenantRunningTasksParams{
			AccountID: acct.accountID, TenantID: acct.tenantID,
		})
		if err != nil {
			t.Fatalf("new tasks (%+v): %v", acct, err)
		}
		for i := range newTasks {
			if newTasks[i].StartedAt.Valid {
				newTasks[i].StartedAt.Time = newTasks[i].StartedAt.Time.UTC()
			}
		}
		if !reflect.DeepEqual(oldTasks, newTasks) {
			t.Fatalf("ListTenantRunningTasks(%+v) mismatch:\nOLD: %+v\nNEW: %+v", acct, oldTasks, newTasks)
		}
	}

	// 6. Parallel Service.TenantRoomActivity end-to-end verification against PG17
	activity, err := collabSvc.TenantRoomActivity(ctx, sdiffOwnerAcctID, sdiffTenantID)
	if err != nil {
		t.Fatalf("Service.TenantRoomActivity: %v", err)
	}
	for _, wantRunning := range []string{"room_dm_cloud", "room_dm_offline", "room_group_active", "room_group_empty", "sc_btw_owner", "sc_queued_online", "sc_running"} {
		if !slices.Contains(activity.RunningRoomIds, wantRunning) {
			t.Fatalf("RunningRoomIds missing %q: %v", wantRunning, activity.RunningRoomIds)
		}
	}
	for _, forbidRunning := range []string{"room_group_departed", "sc_btw_peer", "sc_queued_offline", "sc_queued_removed", "sc_replied", "sc_stale_epoch", "sc_null_status_room"} {
		if slices.Contains(activity.RunningRoomIds, forbidRunning) {
			t.Fatalf("RunningRoomIds unexpectedly included %q: %v", forbidRunning, activity.RunningRoomIds)
		}
	}
	// room_group_active has a failed meta run AND a running thread task -> must NOT also appear failed.
	if slices.Contains(activity.FailedRoomIds, "room_group_active") {
		t.Fatalf("running room_group_active must not also appear in FailedRoomIds: %v", activity.FailedRoomIds)
	}
	if activity.RunningTasks == nil || len(*activity.RunningTasks) < 3 {
		t.Fatalf("expected >= 3 non-quiet running tasks (wi_run_thread, wi_wait_live, wi_off_alt), got %+v", activity.RunningTasks)
	}
}

type explainJSONNode struct {
	NodeType           string            `json:"Node Type"`
	ParentRelationship string            `json:"Parent Relationship"`
	RelationName       string            `json:"Relation Name"`
	IndexName          string            `json:"Index Name"`
	CTEName            string            `json:"CTE Name"`
	SubplanName        string            `json:"Subplan Name"`
	ActualRows         float64           `json:"Actual Rows"`
	ActualLoops        float64           `json:"Actual Loops"`
	SharedHitBlocks    int64             `json:"Shared Hit Blocks"`
	SharedReadBlocks   int64             `json:"Shared Read Blocks"`
	Plans              []explainJSONNode `json:"Plans"`
}

type explainJSONEnvelope struct {
	Plan          explainJSONNode `json:"Plan"`
	PlanningTime  float64         `json:"Planning Time"`
	ExecutionTime float64         `json:"Execution Time"`
	JIT           json.RawMessage `json:"JIT"`
}

type planTreeSummary struct {
	root          explainJSONNode
	nodes         []explainJSONNode
	indexesUsed   map[string]bool
	cteScans      map[string]bool
	maxNodeVisits int64
	maxNodeDesc   string
	totalVisits   int64
	messageVisits int64
	sharedBuffers int64
	execMs        float64
	jitTriggered  bool
	planJSON      string
}

func walkExplainJSONTree(node explainJSONNode, sum *planTreeSummary) {
	sum.nodes = append(sum.nodes, node)
	if node.IndexName != "" {
		sum.indexesUsed[node.IndexName] = true
	}
	if node.NodeType == "CTE Scan" && node.CTEName != "" {
		sum.cteScans[node.CTEName] = true
	}
	visits := int64(math.Round(node.ActualRows * node.ActualLoops))
	sum.totalVisits += visits
	if node.RelationName == "messages" {
		sum.messageVisits += visits
	}
	if visits > sum.maxNodeVisits {
		sum.maxNodeVisits = visits
		sum.maxNodeDesc = fmt.Sprintf("%s(rel=%s,idx=%s,cte=%s,sub=%s,rows=%.0f,loops=%.0f)",
			node.NodeType, node.RelationName, node.IndexName, node.CTEName, node.SubplanName, node.ActualRows, node.ActualLoops)
	}
	for _, child := range node.Plans {
		walkExplainJSONTree(child, sum)
	}
}

// joinInputSubtreeUsesRelation recursively inspects all join-input descendants
// (crossing Hash, Materialize, Subquery Scan, Append, Memoize, Limit, etc.)
// while ignoring correlated SubPlan/InitPlan filters attached to a join node.
func joinInputSubtreeUsesRelation(node explainJSONNode, relation string) bool {
	if node.RelationName == relation {
		return true
	}
	for _, child := range node.Plans {
		if child.ParentRelationship == "SubPlan" || child.ParentRelationship == "InitPlan" {
			continue
		}
		if joinInputSubtreeUsesRelation(child, relation) {
			return true
		}
	}
	return false
}

// planHasHashJoinOverRelation reports whether any Hash Join anywhere in the
// plan tree (including inside SubPlans and InitPlans) hashes or probes the
// named relation directly or through intermediate nodes like Hash/Materialize.
func planHasHashJoinOverRelation(root explainJSONNode, relation string) bool {
	if root.NodeType == "Hash Join" {
		for _, child := range root.Plans {
			if child.ParentRelationship == "Outer" || child.ParentRelationship == "Inner" {
				if joinInputSubtreeUsesRelation(child, relation) {
					return true
				}
			}
		}
	}
	for _, child := range root.Plans {
		if planHasHashJoinOverRelation(child, relation) {
			return true
		}
	}
	return false
}

func inferPGTypes(t *testing.T, args []any) []string {
	t.Helper()
	types := make([]string, len(args))
	for i, a := range args {
		switch a.(type) {
		case string:
			types[i] = "text"
		case bool:
			types[i] = "boolean"
		case int, int32, int64:
			types[i] = "int"
		default:
			t.Fatalf("unsupported prepare arg type %T", a)
		}
	}
	return types
}

func formatSQLLiteral(v any) (string, error) {
	switch x := v.(type) {
	case string:
		return "'" + strings.ReplaceAll(x, "'", "''") + "'", nil
	case bool:
		if x {
			return "true", nil
		}
		return "false", nil
	case int:
		return fmt.Sprintf("%d", x), nil
	case int32:
		return fmt.Sprintf("%d", x), nil
	case int64:
		return fmt.Sprintf("%d", x), nil
	default:
		return "", fmt.Errorf("unsupported prepare arg type %T", v)
	}
}

func explainPreparedPlanJSON(
	t *testing.T,
	ctx context.Context,
	conn *pgxpool.Conn,
	stmtName string,
	cacheMode string,
	sql string,
	paramTypes []string,
	args []any,
	extraLocalSQL string,
) planTreeSummary {
	t.Helper()

	tx, err := conn.Begin(ctx)
	if err != nil {
		t.Fatalf("begin explain tx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, "SET LOCAL plan_cache_mode = "+cacheMode); err != nil {
		t.Fatalf("set plan_cache_mode=%s: %v", cacheMode, err)
	}
	if extraLocalSQL != "" {
		if _, err := tx.Exec(ctx, extraLocalSQL); err != nil {
			t.Fatalf("exec extra local SQL (%s): %v", extraLocalSQL, err)
		}
	}

	prepSQL := fmt.Sprintf("PREPARE %s (%s) AS %s", stmtName, strings.Join(paramTypes, ", "), sql)
	if _, err := tx.Exec(ctx, prepSQL); err != nil {
		t.Fatalf("PREPARE %s failed: %v", stmtName, err)
	}
	defer func() {
		_, _ = tx.Exec(ctx, "DEALLOCATE "+stmtName)
	}()

	litArgs := make([]string, len(args))
	for i, a := range args {
		lit, err := formatSQLLiteral(a)
		if err != nil {
			t.Fatalf("format arg %d: %v", i, err)
		}
		litArgs[i] = lit
	}
	execClause := fmt.Sprintf("EXECUTE %s(%s)", stmtName, strings.Join(litArgs, ", "))

	// Warm the prepared statement once so pg_prepared_statements counters reflect
	// the cached plan mode, then explain it.
	if _, err := tx.Exec(ctx, execClause); err != nil {
		t.Fatalf("warmup %s: %v", execClause, err)
	}

	var rawJSON string
	if err := tx.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+execClause).Scan(&rawJSON); err != nil {
		t.Fatalf("EXPLAIN JSON %s: %v", execClause, err)
	}

	if cacheMode == "force_generic_plan" {
		var (
			stmtText     string
			genericPlans int64
			customPlans  int64
		)
		if err := tx.QueryRow(ctx, `
			SELECT statement, generic_plans, custom_plans
			FROM pg_prepared_statements
			WHERE name = $1`, stmtName).Scan(&stmtText, &genericPlans, &customPlans); err != nil {
			t.Fatalf("inspect pg_prepared_statements for %s: %v", stmtName, err)
		}
		if genericPlans < 1 || customPlans != 0 {
			t.Fatalf("%s force_generic_plan violated: generic_plans=%d custom_plans=%d", stmtName, genericPlans, customPlans)
		}
		if !strings.Contains(stmtText, "$1") || !strings.Contains(stmtText, "$2") {
			t.Fatalf("%s prepared statement missing $1/$2 placeholders: %s", stmtName, stmtText)
		}
	}

	var envelopes []explainJSONEnvelope
	if err := json.Unmarshal([]byte(rawJSON), &envelopes); err != nil || len(envelopes) != 1 {
		t.Fatalf("unmarshal EXPLAIN JSON for %s: err=%v len=%d", stmtName, err, len(envelopes))
	}
	env := envelopes[0]
	sum := planTreeSummary{
		root:          env.Plan,
		indexesUsed:   make(map[string]bool),
		cteScans:      make(map[string]bool),
		sharedBuffers: env.Plan.SharedHitBlocks + env.Plan.SharedReadBlocks,
		execMs:        env.ExecutionTime,
		jitTriggered:  len(env.JIT) > 0 && string(env.JIT) != "null",
		planJSON:      rawJSON,
	}
	walkExplainJSONTree(env.Plan, &sum)
	return sum
}

func seedSidebarPlanInvariantDataset(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	ctx := t.Context()

	seedSQL := `
BEGIN;
ALTER TABLE room_events DISABLE TRIGGER USER;

-- 500 background tenants so PG17 generic-plan selectivity skew matches multi-tenant production
INSERT INTO accounts(id, password_hash, email)
SELECT 'acct_mt_' || i, 'hash', 'mt_' || i || '@example.com'
FROM generate_series(1, 500) AS i;

INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
SELECT 'actor_mt_' || i, 'tenant_mt_' || i, 'human', 'MT Human ' || i, 'acct_mt_' || i, NULL
FROM generate_series(1, 500) AS i;

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id)
SELECT 'room_mt_' || i, 'tenant_mt_' || i, 'MT Room ' || i, 'actor_mt_' || i
FROM generate_series(1, 500) AS i;

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT 'room_mt_' || i, 'tenant_mt_' || i, 'actor_mt_' || i, 'owner', 'actor_mt_' || i, 'ep_mt_' || i
FROM generate_series(1, 500) AS i;

INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
SELECT 'actor_mt_ag_' || i, 'tenant_mt_' || i, 'agent', 'MT Agent ' || i, NULL, 'mt_ag_' || i
FROM generate_series(1, 500) AS i;

INSERT INTO local_computers(computer_id, display_name, status, owner_tenant_id, owner_actor_id, runtime_inventory, workspace_grants, runtime_diagnostics)
SELECT 'comp_mt_' || i, 'MT Comp ' || i, 'online', 'tenant_mt_' || i, 'actor_mt_' || i, '["codex"]', '[]', '[]'
FROM generate_series(1, 500) AS i;

INSERT INTO agent_registrations(actor_id, tenant_id, agent_management_id, status, instructions, runtime_model, created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id)
SELECT 'actor_mt_ag_' || i, 'tenant_mt_' || i, 'mgmt_mt_' || i, 'active', 'MT', 'gpt-5', 'actor_mt_' || i, 'comp_mt_' || i, 'codex', 'g1'
FROM generate_series(1, 500) AS i;

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT 'room_mt_' || i, 'tenant_mt_' || i, 'actor_mt_ag_' || i, 'member', 'actor_mt_' || i, 'ep_mt_ag_' || i
FROM generate_series(1, 500) AS i;

INSERT INTO agent_execution_contexts(context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, room_id, membership_epoch_id, room_kind)
SELECT 'ctx_mt_' || i, 'tenant_mt_' || i, 'actor_mt_ag_' || i, 'mgmt_mt_' || i, 'meta', 'active', 'room_mt_' || i, 'ep_mt_ag_' || i, 'collaboration'
FROM generate_series(1, 500) AS i;

-- Heavy target tenant: 120 rooms (30 direct + 30 group + 60 standard side chats, 30 under room_pi_direct_001)
INSERT INTO accounts(id, password_hash, email) VALUES
  ('acct_pi_1', 'hash', 'pi_1@example.com');

INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
  ('actor_pi_h1', 'tenant_pi_main', 'human', 'PI Human 1', 'acct_pi_1', NULL);

INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
SELECT 'actor_pi_a' || i, 'tenant_pi_main', 'agent', 'PI Agent ' || i, NULL, 'pi_agent_' || i
FROM generate_series(1, 30) AS i;

INSERT INTO local_computers(computer_id, display_name, status, owner_tenant_id, owner_actor_id, runtime_inventory, workspace_grants, runtime_diagnostics) VALUES
  ('comp_pi_on',  'PI Online',  'online',  'tenant_pi_main', 'actor_pi_h1', '["codex"]', '[]', '[]'),
  ('comp_pi_off', 'PI Offline', 'offline', 'tenant_pi_main', 'actor_pi_h1', '["codex"]', '[]', '[]');

INSERT INTO agent_registrations(actor_id, tenant_id, agent_management_id, status, instructions, runtime_model, created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id)
SELECT
  'actor_pi_a' || i, 'tenant_pi_main', 'mgmt_pi_a' || i, 'active', 'Agent', 'gpt-5', 'actor_pi_h1',
  CASE WHEN i <= 25 THEN 'comp_pi_on' ELSE 'comp_pi_off' END, 'codex', 'g1'
FROM generate_series(1, 30) AS i;

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, direct_human_actor_id, direct_agent_actor_id, next_room_seq, created_at, updated_at)
SELECT
  'room_pi_direct_' || lpad(i::text, 3, '0'), 'tenant_pi_main', 'Direct ' || i, 'actor_pi_h1', 'actor_pi_h1', 'actor_pi_a' || i, 40,
  now() - ((200 - i) * interval '1 minute'), now() - ((200 - i) * interval '1 minute')
FROM generate_series(1, 30) AS i;

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, next_room_seq, created_at, updated_at)
SELECT
  'room_pi_group_' || lpad(i::text, 3, '0'), 'tenant_pi_main', 'Group ' || i, 'actor_pi_h1', 40,
  now() - ((160 - i) * interval '1 minute'), now() - ((160 - i) * interval '1 minute')
FROM generate_series(1, 30) AS i;

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, side_chat_of_room_id, side_chat_kind, owner_human_actor_id, memory_excluded, mute_notifications, next_room_seq, created_at, updated_at)
SELECT
  'room_pi_sc_' || lpad(i::text, 3, '0'), 'tenant_pi_main', 'SC ' || i, 'actor_pi_h1',
  CASE WHEN i <= 30 THEN 'room_pi_direct_001' ELSE 'room_pi_direct_' || lpad((((i - 31) % 29) + 2)::text, 3, '0') END,
  'standard', 'actor_pi_h1', false, false, 40,
  now() - ((120 - i) * interval '1 minute'), now() - ((120 - i) * interval '1 minute')
FROM generate_series(1, 60) AS i;

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT id, tenant_id, 'actor_pi_h1', 'owner', 'actor_pi_h1', 'ep_h1_' || id
FROM rooms WHERE tenant_id = 'tenant_pi_main';

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT id, tenant_id, direct_agent_actor_id, 'member', 'actor_pi_h1', 'ep_da_' || id
FROM rooms WHERE tenant_id = 'tenant_pi_main' AND direct_agent_actor_id IS NOT NULL;

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT id, tenant_id, 'actor_pi_a' || ((row_number() OVER (ORDER BY id) - 1) % 25 + 1), 'member', 'actor_pi_h1', 'ep_ga_' || id
FROM rooms WHERE tenant_id = 'tenant_pi_main' AND direct_agent_actor_id IS NULL;

INSERT INTO room_member_states(room_id, actor_id, read_through_room_seq, participation_epoch_id)
SELECT id, 'actor_pi_h1', 15, 'ep_h1_' || id
FROM rooms WHERE tenant_id = 'tenant_pi_main';

-- 3,600 published conversation messages (30 per room) + 3,600 matching room_events
INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload)
SELECT
  'ev_pi_' || r.id || '_' || s, r.tenant_id, r.id, s, 'message.created',
  CASE WHEN (s % 4) = 0 THEN 'actor_pi_h1' ELSE 'actor_pi_a1' END,
  'msg_pi_' || r.id || '_' || s, '{}'::jsonb
FROM rooms r
CROSS JOIN generate_series(1, 30) AS s
WHERE r.tenant_id = 'tenant_pi_main';

INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, room_seq, created_at)
SELECT
  'msg_pi_' || r.id || '_' || s, r.tenant_id, r.id,
  CASE WHEN (s % 4) = 0 THEN 'actor_pi_h1' ELSE 'actor_pi_a1' END,
  'Message ' || s, '[{"type":"text","text":"Message"}]'::jsonb, 'conversation', s,
  now() - ((31 - s) * interval '1 minute')
FROM rooms r
CROSS JOIN generate_series(1, 30) AS s
WHERE r.tenant_id = 'tenant_pi_main';

-- Meta execution contexts (120) + 1,080 alter_ego filler contexts + 3,000 runs (10 running, 10 queued, 2,980 finished)
INSERT INTO agent_execution_contexts(context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, room_id, membership_epoch_id, room_kind)
SELECT
  'ctx_pi_meta_' || rm.room_id, rm.tenant_id, rm.actor_id, replace(rm.actor_id, 'actor_', 'mgmt_'),
  'meta', 'active', rm.room_id, rm.membership_epoch_id,
  CASE WHEN r.direct_agent_actor_id IS NOT NULL THEN 'direct' ELSE 'collaboration' END
FROM room_members rm
JOIN rooms r ON r.id = rm.room_id
JOIN actors a ON a.id = rm.actor_id AND a.kind = 'agent'
WHERE rm.tenant_id = 'tenant_pi_main';

-- 1,000 work items (5 running tasks, 995 resolved) so work_items exceeds tiny-table Seq Scan threshold
INSERT INTO work_items(
  id, tenant_id, number, kind, title, priority, state, resolution,
  created_by_actor_id, updated_by_actor_id, created_at, updated_at,
  quiet, task_execution_generation, task_execution_status, task_execution_revision,
  task_desired_control, task_control_revision, task_control_settled_revision,
  task_execution_updated_at, task_next_reconcile_at, task_lease_generation
)
SELECT
  'wi_pi_' || lpad(i::text, 4, '0'), 'tenant_pi_main', i, 'task', 'Task ' || i, 'medium',
  CASE WHEN i <= 5 THEN 'in_progress' ELSE 'resolved' END,
  CASE WHEN i <= 5 THEN NULL ELSE 'completed' END,
  'actor_pi_h1', 'actor_pi_h1',
  now() - ((1100 - i) * interval '1 minute'), now() - ((1100 - i) * interval '1 minute'),
  false, 1,
  CASE WHEN i <= 5 THEN 'running' ELSE 'idle' END,
  1, 'run', 0, 0, now() - ((1100 - i) * interval '1 minute'), now(), 0
FROM generate_series(1, 1000) AS i;

INSERT INTO task_execution_generations(task_id, tenant_id, generation, result_agent_actor_id, spec, spec_hash, created_at)
SELECT 'wi_pi_' || lpad(i::text, 4, '0'), 'tenant_pi_main', 1, 'actor_pi_a' || ((i - 1) % 25 + 1), '{"prompt":"pi"}'::jsonb, decode(lpad(to_hex(i), 64, '0'), 'hex'), now() - interval '10 minutes'
FROM generate_series(1, 1000) AS i;

INSERT INTO task_execution_participants(task_id, tenant_id, generation, actor_id, agent_management_id, execution_context_ref)
SELECT 'wi_pi_' || lpad(i::text, 4, '0'), 'tenant_pi_main', 1, 'actor_pi_a' || ((i - 1) % 25 + 1), 'mgmt_pi_a' || ((i - 1) % 25 + 1), '{}'::jsonb
FROM generate_series(1, 1000) AS i;

INSERT INTO work_item_room_links(work_item_id, tenant_id, room_id, link_type, linked_by_actor_id)
SELECT 'wi_pi_' || lpad(i::text, 4, '0'), 'tenant_pi_main', 'room_pi_group_' || lpad(((i - 1) % 30 + 1)::text, 3, '0'), 'origin', 'actor_pi_h1'
FROM generate_series(1, 1000) AS i;

INSERT INTO agent_execution_contexts(context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, task_id)
SELECT
  'ctx_pi_ae_' || lpad(i::text, 3, '0'), 'tenant_pi_main', 'actor_pi_a' || ((i - 1) % 25 + 1),
  'mgmt_pi_a' || ((i - 1) % 25 + 1), 'alter_ego', 'active', 'wi_pi_' || lpad(i::text, 4, '0')
FROM generate_series(1, 100) AS i;

-- 2,980 finished runs across meta contexts (recent 7d) + 10 running + 10 queued + 5 alter_ego runs
WITH numbered_ctx AS (
  SELECT context_key, room_id, row_number() OVER (ORDER BY context_key) AS rn
  FROM agent_execution_contexts
  WHERE context_kind = 'meta' AND tenant_id = 'tenant_pi_main'
)
INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id, visibility_kind)
SELECT
  'run_pi_fin_' || lpad(i::text, 5, '0'),
  nc.context_key,
  CASE WHEN (i % 15) = 0 THEN 'failed' ELSE 'succeeded' END,
  CASE WHEN (i % 15) = 0 THEN '{"type":"failed","failure":{"code":"timeout"}}'::jsonb ELSE '{"type":"succeeded"}'::jsonb END,
  now() - interval '1 hour' - ((2980 - i) * interval '1 minute'),
  now() - interval '1 hour' - ((2980 - i) * interval '1 minute') + interval '10 seconds',
  now() - interval '1 hour' - ((2980 - i) * interval '1 minute') + interval '1 second',
  now() - interval '1 hour' - ((2980 - i) * interval '1 minute') + interval '10 seconds',
  1, nc.room_id, 'foreground'
FROM generate_series(1, 2980) AS i
JOIN numbered_ctx nc ON nc.rn = ((i - 1) % 120) + 1;

WITH numbered_ctx AS (
  SELECT context_key, room_id, row_number() OVER (ORDER BY context_key) AS rn
  FROM agent_execution_contexts
  WHERE context_kind = 'meta' AND tenant_id = 'tenant_pi_main'
)
INSERT INTO agent_local_runs(run_id, context_key, status, created_at, updated_at, started_at, attempt_count, status_room_id, visibility_kind)
SELECT
  'run_pi_act_' || nc.rn, nc.context_key,
  CASE WHEN nc.rn <= 10 THEN 'running' ELSE 'queued' END,
  now() - interval '2 minutes', now() - interval '1 minute',
  CASE WHEN nc.rn <= 10 THEN now() - interval '2 minutes' ELSE NULL END,
  1, nc.room_id, 'foreground'
FROM numbered_ctx nc
WHERE nc.rn <= 20;

INSERT INTO agent_local_runs(run_id, context_key, status, created_at, updated_at, started_at, attempt_count)
SELECT 'run_pi_ae_' || i, 'ctx_pi_ae_' || lpad(i::text, 3, '0'), 'running', now() - interval '5 minutes', now() - interval '1 minute', now() - interval '5 minutes', 1
FROM generate_series(1, 5) AS i;

ALTER TABLE room_events ENABLE TRIGGER USER;
COMMIT;
ANALYZE;
`
	if _, err := pool.Exec(ctx, seedSQL); err != nil {
		t.Fatalf("seed plan-invariant dataset: %v", err)
	}
}

// TestSidebarHotPathPG17PlanInvariants validates PREPARE/EXECUTE plans under
// both plan_cache_mode=auto and plan_cache_mode=force_generic_plan across a
// multi-tenant PG17 dataset, recursively inspecting every plan node to guard
// against seq scans, finished-run scans, Hash Joins on messages, and M*R
// planner flips.
func TestSidebarHotPathPG17PlanInvariants(t *testing.T) {
	allowParallelIntegrationTest(t)
	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(t.Context(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	seedSidebarPlanInvariantDataset(t, pool)

	ctx := t.Context()
	capture := &sqlCaptureDB{pool: pool}
	cq := store.New(capture)

	type capturedQuery struct {
		name              string
		sql               string
		paramTypes        []string
		args              []any
		requireIndexes    []string
		requireCTEScans   []string
		maxSingleNodeVis  int64
		maxTotalVisits    int64
		forbidFinishedIdx bool
	}

	var specs []capturedQuery

	if _, err := cq.ListSideChatsForTenantAccount(ctx, store.ListSideChatsForTenantAccountParams{
		AccountID: "acct_pi_1", TenantID: "tenant_pi_main", IncludeArchived: false, EphemeralFilter: "exclude",
	}); err != nil {
		t.Fatal(err)
	}
	specs = append(specs, capturedQuery{
		name:              "ListSideChatsForTenantAccount",
		sql:               capture.lastSQL,
		paramTypes:        inferPGTypes(t, capture.lastArgs),
		args:              slices.Clone(capture.lastArgs),
		requireIndexes:    []string{"agent_local_runs_one_running_idx", "agent_local_runs_queue_idx", "room_events_tenant_projection_message_seq_idx"},
		requireCTEScans:   []string{"active_meta_runs"},
		maxSingleNodeVis:  2500,
		maxTotalVisits:    12000,
		forbidFinishedIdx: true,
	})

	if _, err := cq.ListSideChatsForDirectRoom(ctx, store.ListSideChatsForDirectRoomParams{
		AccountID: "acct_pi_1", ParentRoomID: "room_pi_direct_001", SideChatKind: "", IncludeArchived: false, EphemeralFilter: "exclude",
	}); err != nil {
		t.Fatal(err)
	}
	specs = append(specs, capturedQuery{
		name:              "ListSideChatsForDirectRoom",
		sql:               capture.lastSQL,
		paramTypes:        inferPGTypes(t, capture.lastArgs),
		args:              slices.Clone(capture.lastArgs),
		requireIndexes:    []string{"agent_local_runs_one_running_idx", "agent_local_runs_queue_idx", "room_events_tenant_projection_message_seq_idx"},
		requireCTEScans:   []string{"active_meta_runs"},
		maxSingleNodeVis:  1500,
		maxTotalVisits:    7000,
		forbidFinishedIdx: true,
	})

	if _, err := cq.GetSideChatSummaryForAccount(ctx, store.GetSideChatSummaryForAccountParams{
		AccountID: "acct_pi_1", SideChatID: "room_pi_sc_001", ParentRoomID: "room_pi_direct_001",
	}); err != nil {
		t.Fatal(err)
	}
	specs = append(specs, capturedQuery{
		name:              "GetSideChatSummaryForAccount",
		sql:               capture.lastSQL,
		paramTypes:        inferPGTypes(t, capture.lastArgs),
		args:              slices.Clone(capture.lastArgs),
		requireIndexes:    []string{"agent_local_runs_one_running_idx", "agent_local_runs_queue_idx", "room_events_tenant_projection_message_seq_idx"},
		maxSingleNodeVis:  100,
		maxTotalVisits:    400,
		forbidFinishedIdx: true,
	})

	if _, err := cq.ListRoomsForTenantAccount(ctx, store.ListRoomsForTenantAccountParams{
		AccountID: "acct_pi_1", TenantID: "tenant_pi_main", Cursor: "", PageLimit: 200,
	}); err != nil {
		t.Fatal(err)
	}
	specs = append(specs, capturedQuery{
		name:             "ListRoomsForTenantAccount",
		sql:              capture.lastSQL,
		paramTypes:       inferPGTypes(t, capture.lastArgs),
		args:             slices.Clone(capture.lastArgs),
		requireIndexes:   []string{"room_events_tenant_projection_message_seq_idx"},
		maxSingleNodeVis: 2500,
		maxTotalVisits:   12000,
	})

	if _, err := cq.ListRunningRoomIDsForTenantAccount(ctx, store.ListRunningRoomIDsForTenantAccountParams{
		AccountID: "acct_pi_1", TenantID: "tenant_pi_main",
	}); err != nil {
		t.Fatal(err)
	}
	runningSpec := capturedQuery{
		name:              "ListRunningRoomIDsForTenantAccount",
		sql:               capture.lastSQL,
		paramTypes:        inferPGTypes(t, capture.lastArgs),
		args:              slices.Clone(capture.lastArgs),
		requireIndexes:    []string{"agent_local_runs_one_running_idx", "agent_local_runs_queue_idx"},
		requireCTEScans:   []string{"active_meta_runs"},
		maxSingleNodeVis:  600,
		maxTotalVisits:    2500,
		forbidFinishedIdx: true,
	}
	specs = append(specs, runningSpec)

	if _, err := cq.ListFailedRoomRunsForTenantAccount(ctx, store.ListFailedRoomRunsForTenantAccountParams{
		AccountID: "acct_pi_1", TenantID: "tenant_pi_main",
	}); err != nil {
		t.Fatal(err)
	}
	specs = append(specs, capturedQuery{
		name:             "ListFailedRoomRunsForTenantAccount",
		sql:              capture.lastSQL,
		paramTypes:       inferPGTypes(t, capture.lastArgs),
		args:             slices.Clone(capture.lastArgs),
		requireIndexes:   []string{"agent_local_runs_recent_context_idx"},
		maxSingleNodeVis: 600,
		maxTotalVisits:   4000,
	})

	if _, err := cq.ListTenantRunningTasks(ctx, store.ListTenantRunningTasksParams{
		AccountID: "acct_pi_1", TenantID: "tenant_pi_main",
	}); err != nil {
		t.Fatal(err)
	}
	specs = append(specs, capturedQuery{
		name:             "ListTenantRunningTasks",
		sql:              capture.lastSQL,
		paramTypes:       inferPGTypes(t, capture.lastArgs),
		args:             slices.Clone(capture.lastArgs),
		requireIndexes:   []string{"work_items_tenant_running_tasks_idx", "agent_local_runs_recent_context_idx"},
		maxSingleNodeVis: 300,
		maxTotalVisits:   1200,
	})

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Release()

	assertPlanInvariants := func(sp capturedQuery, mode string, sum planTreeSummary) {
		t.Helper()
		t.Logf("%s [%s]: exec=%.3fms buffers=%d maxV=%d (%s) totV=%d",
			sp.name, mode, sum.execMs, sum.sharedBuffers, sum.maxNodeVisits, sum.maxNodeDesc, sum.totalVisits)

		if planHasHashJoinOverRelation(sum.root, "messages") {
			t.Fatalf("%s [%s] performed forbidden Hash Join over messages:\n%s", sp.name, mode, sum.planJSON)
		}
		for _, n := range sum.nodes {
			if n.NodeType == "Seq Scan" && n.RelationName == "actors" {
				t.Fatalf("%s [%s] performed forbidden Seq Scan on actors:\n%s", sp.name, mode, sum.planJSON)
			}
			if n.NodeType == "Seq Scan" && n.RelationName == "agent_local_runs" {
				t.Fatalf("%s [%s] performed forbidden Seq Scan on agent_local_runs:\n%s", sp.name, mode, sum.planJSON)
			}
			if n.NodeType == "Seq Scan" && n.RelationName == "agent_execution_contexts" {
				t.Fatalf("%s [%s] performed forbidden Seq Scan on agent_execution_contexts:\n%s", sp.name, mode, sum.planJSON)
			}
			if n.NodeType == "Seq Scan" && n.RelationName == "messages" {
				t.Fatalf("%s [%s] performed forbidden Seq Scan on messages:\n%s", sp.name, mode, sum.planJSON)
			}
			if sp.forbidFinishedIdx && n.IndexName == "agent_local_runs_context_key_run_id_key" {
				t.Fatalf("%s [%s] scanned finished runs via agent_local_runs_context_key_run_id_key:\n%s", sp.name, mode, sum.planJSON)
			}
		}
		for _, idx := range sp.requireIndexes {
			if !sum.indexesUsed[idx] {
				t.Fatalf("%s [%s] missing required index %q (saw %v):\n%s", sp.name, mode, idx, sum.indexesUsed, sum.planJSON)
			}
		}
		for _, cte := range sp.requireCTEScans {
			if !sum.cteScans[cte] {
				t.Fatalf("%s [%s] missing materialized CTE Scan on %q (saw %v):\n%s", sp.name, mode, cte, sum.cteScans, sum.planJSON)
			}
		}
		if sum.maxNodeVisits > sp.maxSingleNodeVis {
			t.Fatalf("%s [%s] max single-node visits %d (%s) exceeded bound %d:\n%s",
				sp.name, mode, sum.maxNodeVisits, sum.maxNodeDesc, sp.maxSingleNodeVis, sum.planJSON)
		}
		if sum.totalVisits > sp.maxTotalVisits {
			t.Fatalf("%s [%s] total plan visits %d exceeded bound %d:\n%s",
				sp.name, mode, sum.totalVisits, sp.maxTotalVisits, sum.planJSON)
		}
	}

	for i, sp := range specs {
		for _, mode := range []string{"auto", "force_generic_plan"} {
			stmtName := fmt.Sprintf("stmt_pi_%d_%s", i, mode)
			sum := explainPreparedPlanJSON(t, ctx, conn, stmtName, mode, sp.sql, sp.paramTypes, sp.args, "")
			assertPlanInvariants(sp, mode, sum)
		}
	}

	// Stress ListRunningRoomIDsForTenantAccount under forced Nested Loop + force_generic_plan
	// to prove the M*R rooms x rooms / agent_local_run_replied planner flip cannot recur.
	flipSum := explainPreparedPlanJSON(
		t, ctx, conn, "stmt_pi_flip_stress", "force_generic_plan",
		runningSpec.sql, runningSpec.paramTypes, runningSpec.args,
		"SET LOCAL enable_hashjoin = off; SET LOCAL enable_mergejoin = off;",
	)
	assertPlanInvariants(runningSpec, "force_generic_plan+no_hash_merge", flipSum)
}

// TestPlanHasHashJoinOverRelationCatchesNestedHashScan verifies that the
// recursive Hash Join invariant detector catches PG17 Hash Join -> Hash ->
// Seq Scan / Materialize / SubPlan structures over messages while ignoring
// unrelated SubPlans attached to outer Hash Joins on other tables.
func TestPlanHasHashJoinOverRelationCatchesNestedHashScan(t *testing.T) {
	allowParallelIntegrationTest(t)

	cases := []struct {
		name     string
		planJSON string
		want     bool
	}{
		{
			name: "hash join hashing seq scan on messages",
			planJSON: `{
				"Node Type": "Nested Loop",
				"Plans": [{
					"Node Type": "Hash Join",
					"Parent Relationship": "Inner",
					"Plans": [
						{"Node Type": "Index Only Scan", "Parent Relationship": "Outer", "Relation Name": "room_events"},
						{"Node Type": "Hash", "Parent Relationship": "Inner", "Plans": [
							{"Node Type": "Seq Scan", "Parent Relationship": "Outer", "Relation Name": "messages"}
						]}
					]
				}]
			}`,
			want: true,
		},
		{
			name: "hash join over materialize and subquery scan on messages",
			planJSON: `{
				"Node Type": "Hash Join",
				"Plans": [
					{"Node Type": "Index Scan", "Parent Relationship": "Outer", "Relation Name": "room_events"},
					{"Node Type": "Hash", "Parent Relationship": "Inner", "Plans": [
						{"Node Type": "Materialize", "Parent Relationship": "Outer", "Plans": [
							{"Node Type": "Subquery Scan", "Parent Relationship": "Outer", "Plans": [
								{"Node Type": "Index Scan", "Parent Relationship": "Subquery", "Relation Name": "messages"}
							]}
						]}
					]}
				]
			}`,
			want: true,
		},
		{
			name: "hash join on room_member_states with unrelated filter subplan touching messages",
			planJSON: `{
				"Node Type": "Hash Join",
				"Plans": [
					{"Node Type": "Index Scan", "Parent Relationship": "Outer", "Relation Name": "rooms"},
					{"Node Type": "Hash", "Parent Relationship": "Inner", "Plans": [
						{"Node Type": "Seq Scan", "Parent Relationship": "Outer", "Relation Name": "room_member_states"}
					]},
					{"Node Type": "Subquery Scan", "Parent Relationship": "SubPlan", "Plans": [
						{"Node Type": "Index Scan", "Parent Relationship": "Outer", "Relation Name": "messages"}
					]}
				]
			}`,
			want: false,
		},
		{
			name: "nested hash join inside subplan over messages",
			planJSON: `{
				"Node Type": "Nested Loop",
				"Plans": [
					{"Node Type": "Index Scan", "Parent Relationship": "Outer", "Relation Name": "rooms"},
					{"Node Type": "Aggregate", "Parent Relationship": "SubPlan", "Plans": [
						{"Node Type": "Hash Join", "Parent Relationship": "Outer", "Plans": [
							{"Node Type": "Index Scan", "Parent Relationship": "Outer", "Relation Name": "room_events"},
							{"Node Type": "Hash", "Parent Relationship": "Inner", "Plans": [
								{"Node Type": "Seq Scan", "Parent Relationship": "Outer", "Relation Name": "messages"}
							]}
						]}
					]}
				]
			}`,
			want: true,
		},
	}

	for _, tc := range cases {
		var root explainJSONNode
		if err := json.Unmarshal([]byte(tc.planJSON), &root); err != nil {
			t.Fatalf("%s: unmarshal: %v", tc.name, err)
		}
		if got := planHasHashJoinOverRelation(root, "messages"); got != tc.want {
			t.Fatalf("%s: planHasHashJoinOverRelation = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func seedSidebarHighWatermarkDataset(t *testing.T, pool *pgxpool.Pool) {
	t.Helper()
	ctx := t.Context()

	seedSQL := `
BEGIN;
ALTER TABLE room_events DISABLE TRIGGER USER;

INSERT INTO accounts(id, password_hash, email)
SELECT 'acct_hw_bg_' || i, 'hash', 'hw_bg_' || i || '@example.com'
FROM generate_series(1, 500) AS i;

INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
SELECT 'actor_hw_bg_' || i, 'tenant_hw_bg_' || i, 'human', 'HW BG ' || i, 'acct_hw_bg_' || i, NULL
FROM generate_series(1, 500) AS i;

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id)
SELECT 'room_hw_bg_' || i, 'tenant_hw_bg_' || i, 'HW BG Room ' || i, 'actor_hw_bg_' || i
FROM generate_series(1, 500) AS i;

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT 'room_hw_bg_' || i, 'tenant_hw_bg_' || i, 'actor_hw_bg_' || i, 'owner', 'actor_hw_bg_' || i, 'ep_hw_bg_' || i
FROM generate_series(1, 500) AS i;

INSERT INTO accounts(id, password_hash, email) VALUES ('acct_hw_1', 'hash', 'hw_1@example.com');
INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
  ('actor_hw_h1', 'tenant_hw_main', 'human', 'HW Human', 'acct_hw_1', NULL);
INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
SELECT 'actor_hw_a' || i, 'tenant_hw_main', 'agent', 'HW Agent ' || i, NULL, 'hw_agent_' || i
FROM generate_series(1, 30) AS i;

INSERT INTO local_computers(computer_id, display_name, status, owner_tenant_id, owner_actor_id, runtime_inventory, workspace_grants, runtime_diagnostics)
VALUES ('comp_hw_on', 'HW Online', 'online', 'tenant_hw_main', 'actor_hw_h1', '["codex"]', '[]', '[]');

INSERT INTO agent_registrations(actor_id, tenant_id, agent_management_id, status, instructions, runtime_model, created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id)
SELECT 'actor_hw_a' || i, 'tenant_hw_main', 'mgmt_hw_a' || i, 'active', 'HW', 'gpt-5', 'actor_hw_h1', 'comp_hw_on', 'codex', 'g1'
FROM generate_series(1, 30) AS i;

-- 60 standard rooms (30 direct + 30 group) + 60 side-chat rooms under room_hw_direct_001
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, direct_human_actor_id, direct_agent_actor_id, next_room_seq, created_at, updated_at)
SELECT 'room_hw_direct_' || lpad(i::text, 3, '0'), 'tenant_hw_main', 'HW Direct ' || i, 'actor_hw_h1', 'actor_hw_h1', 'actor_hw_a' || i, 1000,
       now() - ((200 - i) * interval '1 minute'), now() - ((200 - i) * interval '1 minute')
FROM generate_series(1, 30) AS i;

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, next_room_seq, created_at, updated_at)
SELECT 'room_hw_group_' || lpad(i::text, 3, '0'), 'tenant_hw_main', 'HW Group ' || i, 'actor_hw_h1', 1000,
       now() - ((150 - i) * interval '1 minute'), now() - ((150 - i) * interval '1 minute')
FROM generate_series(1, 30) AS i;

INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, side_chat_of_room_id, side_chat_kind, owner_human_actor_id, memory_excluded, mute_notifications, next_room_seq, created_at, updated_at)
SELECT 'room_hw_sc_' || lpad(i::text, 3, '0'), 'tenant_hw_main', 'HW SC ' || i, 'actor_hw_h1', 'room_hw_direct_001',
       'standard', 'actor_hw_h1', false, false, 1000,
       now() - ((100 - i) * interval '1 minute'), now() - ((100 - i) * interval '1 minute')
FROM generate_series(1, 60) AS i;

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT id, tenant_id, 'actor_hw_h1', 'owner', 'actor_hw_h1', 'ep_hwh1_' || id
FROM rooms WHERE tenant_id = 'tenant_hw_main';

INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT id, tenant_id, COALESCE(direct_agent_actor_id, 'actor_hw_a1'), 'member', 'actor_hw_h1', 'ep_hwag_' || id
FROM rooms WHERE tenant_id = 'tenant_hw_main';

-- Steady-state high-watermark: read_through_room_seq = 999 (1 unread message per room)
INSERT INTO room_member_states(room_id, actor_id, read_through_room_seq, participation_epoch_id)
SELECT id, 'actor_hw_h1', 999, 'ep_hwh1_' || id
FROM rooms WHERE tenant_id = 'tenant_hw_main';

-- 120 rooms x 1,000 interleaved messages (120,000 events + 120,000 messages)
INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload)
SELECT 'ev_hw_' || r.id || '_' || s, r.tenant_id, r.id, s, 'message.created',
       CASE WHEN s = 1000 THEN 'actor_hw_a1' WHEN (s % 2) = 0 THEN 'actor_hw_h1' ELSE 'actor_hw_a1' END,
       'msg_hw_' || r.id || '_' || s, '{}'::jsonb
FROM generate_series(1, 1000) AS s
CROSS JOIN rooms r
WHERE r.tenant_id = 'tenant_hw_main'
ORDER BY s, r.id;

INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, message_kind, room_seq, created_at)
SELECT 'msg_hw_' || r.id || '_' || s, r.tenant_id, r.id,
       CASE WHEN s = 1000 THEN 'actor_hw_a1' WHEN (s % 2) = 0 THEN 'actor_hw_h1' ELSE 'actor_hw_a1' END,
       'HW Msg ' || s, '[{"type":"text","text":"HW Msg"}]'::jsonb, 'conversation', s,
       now() - ((1001 - s) * interval '1 second')
FROM generate_series(1, 1000) AS s
CROSS JOIN rooms r
WHERE r.tenant_id = 'tenant_hw_main'
ORDER BY s, r.id;

INSERT INTO agent_execution_contexts(context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, room_id, membership_epoch_id, room_kind)
SELECT 'ctx_hw_' || rm.room_id, rm.tenant_id, rm.actor_id, replace(rm.actor_id, 'actor_', 'mgmt_'), 'meta', 'active', rm.room_id, rm.membership_epoch_id,
       CASE WHEN r.direct_agent_actor_id IS NOT NULL THEN 'direct' ELSE 'collaboration' END
FROM room_members rm
JOIN rooms r ON r.id = rm.room_id
WHERE rm.tenant_id = 'tenant_hw_main' AND rm.actor_id <> 'actor_hw_h1';

WITH numbered AS (
  SELECT context_key, room_id, row_number() OVER (ORDER BY context_key) AS rn
  FROM agent_execution_contexts WHERE tenant_id = 'tenant_hw_main'
)
INSERT INTO agent_local_runs(run_id, context_key, status, terminal, created_at, updated_at, started_at, finished_at, attempt_count, status_room_id, visibility_kind)
SELECT 'run_hw_fin_' || i, n.context_key, 'succeeded', '{"type":"succeeded"}'::jsonb,
       now() - interval '2 hours' - (i * interval '1 minute'), now() - interval '2 hours' - (i * interval '1 minute'),
       now() - interval '2 hours' - (i * interval '1 minute'), now() - interval '2 hours' - (i * interval '1 minute'),
       1, n.room_id, 'foreground'
FROM generate_series(1, 2000) AS i
JOIN numbered n ON n.rn = ((i - 1) % 120) + 1;

WITH numbered AS (
  SELECT context_key, room_id, row_number() OVER (ORDER BY context_key) AS rn
  FROM agent_execution_contexts WHERE tenant_id = 'tenant_hw_main'
)
INSERT INTO agent_local_runs(run_id, context_key, status, created_at, updated_at, started_at, attempt_count, status_room_id, visibility_kind)
SELECT 'run_hw_act_' || n.rn, n.context_key, CASE WHEN n.rn <= 10 THEN 'running' ELSE 'queued' END,
       now() - interval '1 minute', now() - interval '30 seconds',
       CASE WHEN n.rn <= 10 THEN now() - interval '1 minute' ELSE NULL END, 1, n.room_id, 'foreground'
FROM numbered n WHERE n.rn <= 20;

ALTER TABLE room_events ENABLE TRIGGER USER;
COMMIT;
`
	if _, err := pool.Exec(ctx, seedSQL); err != nil {
		t.Fatalf("seed high-watermark dataset: %v", err)
	}
	if _, err := pool.Exec(ctx, "VACUUM ANALYZE"); err != nil {
		t.Fatalf("vacuum analyze high-watermark dataset: %v", err)
	}
}

// TestSidebarHotPathPG17HighWatermarkPlanInvariants guards against steady-state
// unread-count scan blowups on deep interleaved histories (60 side-chat + 60
// standard rooms x 1,000 messages, read_through_room_seq = 999) under both
// auto and force_generic_plan.
func TestSidebarHotPathPG17HighWatermarkPlanInvariants(t *testing.T) {
	allowParallelIntegrationTest(t)
	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(t.Context(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	seedSidebarHighWatermarkDataset(t, pool)

	ctx := t.Context()
	capture := &sqlCaptureDB{pool: pool}
	cq := store.New(capture)

	type hwSpec struct {
		name             string
		sql              string
		paramTypes       []string
		args             []any
		maxMessageVisits int64
		maxSharedBuffers int64
		forbidFinished   bool
	}

	var specs []hwSpec

	scTenantRows, err := cq.ListSideChatsForTenantAccount(ctx, store.ListSideChatsForTenantAccountParams{
		AccountID: "acct_hw_1", TenantID: "tenant_hw_main", IncludeArchived: false, EphemeralFilter: "exclude",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(scTenantRows) != 60 || scTenantRows[0].UnreadMessageCount != 1 {
		t.Fatalf("unexpected high-watermark tenant side-chat rows=%d unread=%d", len(scTenantRows), scTenantRows[0].UnreadMessageCount)
	}
	specs = append(specs, hwSpec{
		name:             "ListSideChatsForTenantAccount",
		sql:              capture.lastSQL,
		paramTypes:       inferPGTypes(t, capture.lastArgs),
		args:             slices.Clone(capture.lastArgs),
		maxMessageVisits: 200,
		maxSharedBuffers: 4000,
		forbidFinished:   true,
	})

	scDirectRows, err := cq.ListSideChatsForDirectRoom(ctx, store.ListSideChatsForDirectRoomParams{
		AccountID: "acct_hw_1", ParentRoomID: "room_hw_direct_001", SideChatKind: "", IncludeArchived: false, EphemeralFilter: "exclude",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(scDirectRows) != 60 || scDirectRows[0].UnreadMessageCount != 1 {
		t.Fatalf("unexpected high-watermark direct side-chat rows=%d unread=%d", len(scDirectRows), scDirectRows[0].UnreadMessageCount)
	}
	specs = append(specs, hwSpec{
		name:             "ListSideChatsForDirectRoom",
		sql:              capture.lastSQL,
		paramTypes:       inferPGTypes(t, capture.lastArgs),
		args:             slices.Clone(capture.lastArgs),
		maxMessageVisits: 200,
		maxSharedBuffers: 4000,
		forbidFinished:   true,
	})

	scSummary, err := cq.GetSideChatSummaryForAccount(ctx, store.GetSideChatSummaryForAccountParams{
		AccountID: "acct_hw_1", SideChatID: "room_hw_sc_001", ParentRoomID: "room_hw_direct_001",
	})
	if err != nil {
		t.Fatal(err)
	}
	if scSummary.UnreadMessageCount != 1 {
		t.Fatalf("unexpected high-watermark summary unread=%d", scSummary.UnreadMessageCount)
	}
	specs = append(specs, hwSpec{
		name:             "GetSideChatSummaryForAccount",
		sql:              capture.lastSQL,
		paramTypes:       inferPGTypes(t, capture.lastArgs),
		args:             slices.Clone(capture.lastArgs),
		maxMessageVisits: 10,
		maxSharedBuffers: 300,
		forbidFinished:   true,
	})

	roomRows, err := cq.ListRoomsForTenantAccount(ctx, store.ListRoomsForTenantAccountParams{
		AccountID: "acct_hw_1", TenantID: "tenant_hw_main", Cursor: "", PageLimit: 200,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(roomRows) != 60 || roomRows[0].UnreadMessageCount != 1 {
		t.Fatalf("unexpected high-watermark room rows=%d unread=%d", len(roomRows), roomRows[0].UnreadMessageCount)
	}
	specs = append(specs, hwSpec{
		name:             "ListRoomsForTenantAccount",
		sql:              capture.lastSQL,
		paramTypes:       inferPGTypes(t, capture.lastArgs),
		args:             slices.Clone(capture.lastArgs),
		maxMessageVisits: 250,
		maxSharedBuffers: 5000,
	})

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Release()

	for i, sp := range specs {
		for _, mode := range []string{"auto", "force_generic_plan"} {
			stmtName := fmt.Sprintf("stmt_hw_%d_%s", i, mode)
			sum := explainPreparedPlanJSON(t, ctx, conn, stmtName, mode, sp.sql, sp.paramTypes, sp.args, "")
			t.Logf("HW %s [%s]: exec=%.3fms buffers=%d msgVisits=%d jit=%v maxV=%d (%s)",
				sp.name, mode, sum.execMs, sum.sharedBuffers, sum.messageVisits, sum.jitTriggered, sum.maxNodeVisits, sum.maxNodeDesc)

			if planHasHashJoinOverRelation(sum.root, "messages") {
				t.Fatalf("HW %s [%s] performed forbidden Hash Join over messages:\n%s", sp.name, mode, sum.planJSON)
			}
			if sum.jitTriggered {
				t.Fatalf("HW %s [%s] triggered LLVM JIT compilation unexpectedly:\n%s", sp.name, mode, sum.planJSON)
			}
			for _, n := range sum.nodes {
				if n.NodeType == "Seq Scan" && (n.RelationName == "actors" || n.RelationName == "agent_local_runs" || n.RelationName == "messages" || n.RelationName == "room_events") {
					t.Fatalf("HW %s [%s] performed forbidden Seq Scan on %s:\n%s", sp.name, mode, n.RelationName, sum.planJSON)
				}
				if n.IndexName == "messages_room_conversation_author_idx" && n.ActualLoops > 0 {
					t.Fatalf("HW %s [%s] executed full-room scan via messages_room_conversation_author_idx (loops=%.0f rows=%.0f):\n%s",
						sp.name, mode, n.ActualLoops, n.ActualRows, sum.planJSON)
				}
				if sp.forbidFinished && n.IndexName == "agent_local_runs_context_key_run_id_key" {
					t.Fatalf("HW %s [%s] scanned finished runs via agent_local_runs_context_key_run_id_key:\n%s", sp.name, mode, sum.planJSON)
				}
			}
			if sum.messageVisits > sp.maxMessageVisits {
				t.Fatalf("HW %s [%s] message visits %d exceeded bound %d:\n%s", sp.name, mode, sum.messageVisits, sp.maxMessageVisits, sum.planJSON)
			}
			if sum.sharedBuffers > sp.maxSharedBuffers {
				t.Fatalf("HW %s [%s] shared buffers %d exceeded bound %d:\n%s", sp.name, mode, sum.sharedBuffers, sp.maxSharedBuffers, sum.planJSON)
			}
		}
	}
}
