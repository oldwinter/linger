-- name: AgentRuntimeDatabaseNow :one
SELECT clock_timestamp()::timestamptz;

-- name: GetMaterializableAgentRuntimeRegistrationByManagementID :one
SELECT registration.actor_id,registration.tenant_id,registration.status,
       registration.agent_management_id,registration.configuration_revision,
       registration.runtime_configuration_revision,registration.assignment_revision,
       registration.instructions,registration.runtime_model,registration.runtime_reasoning_effort,
       registration.computer_id,
       registration.local_runtime_type,registration.workspace_grant_id,
       registration.agent_type,registration.created_by_actor_id,
       registration.represented_human_actor_id,registration.user_artifact_owner_actor_id,
       actor.display_name
FROM agent_registrations registration
JOIN actors actor
  ON actor.id=registration.actor_id
 AND actor.tenant_id=registration.tenant_id
WHERE registration.agent_management_id=sqlc.arg(agent_management_id)::text
  AND registration.status='active';

-- name: GetAgentRuntimeRegistrationForRunnerByManagementID :one
SELECT registration.actor_id,registration.tenant_id,registration.status,
       registration.agent_management_id,registration.configuration_revision,
       registration.runtime_configuration_revision,registration.assignment_revision,
       registration.instructions,registration.runtime_model,registration.runtime_reasoning_effort,
       registration.computer_id,
       registration.local_runtime_type,registration.workspace_grant_id,
       registration.agent_type,registration.created_by_actor_id,
       registration.represented_human_actor_id,registration.user_artifact_owner_actor_id,
       actor.display_name
FROM agent_registrations registration
JOIN actors actor
  ON actor.id=registration.actor_id
 AND actor.tenant_id=registration.tenant_id
WHERE registration.agent_management_id=sqlc.arg(agent_management_id)::text
  AND registration.status IN ('active','revoked');

-- name: ListMaterializableAgentRuntimeRegistrationsAfter :many
SELECT COALESCE(registration.agent_management_id,'')::text AS agent_management_id
FROM agent_registrations registration
WHERE registration.agent_management_id IS NOT NULL
  AND registration.agent_management_id>sqlc.arg(after_management_id)::text
  AND registration.status='active'
ORDER BY registration.agent_management_id
LIMIT sqlc.arg(row_limit)::integer;

-- name: InsertAgentExecutionContext :execrows
INSERT INTO agent_execution_contexts(
    context_key,tenant_id,agent_actor_id,agent_management_id,
    context_kind,task_id,room_id,room_kind,membership_epoch_id,document_id,target_residency
)
SELECT
    sqlc.arg(context_key)::text,registration.tenant_id,registration.actor_id,
    registration.agent_management_id,sqlc.arg(context_kind)::text,
    sqlc.narg(task_id)::text,sqlc.narg(room_id)::text,
    CASE
        WHEN sqlc.arg(context_kind)::text='meta' AND sqlc.narg(room_id)::text IS NOT NULL THEN
            CASE WHEN EXISTS (
                SELECT 1 FROM rooms direct
                LEFT JOIN rooms parent
                  ON parent.id=direct.side_chat_of_room_id
                 AND parent.tenant_id=direct.tenant_id
                WHERE direct.id=sqlc.narg(room_id)::text
                  AND direct.tenant_id=registration.tenant_id
                  AND (
                    direct.direct_agent_actor_id IS NOT NULL
                    OR direct.channel_agent_actor_id IS NOT NULL
                    OR (
                      direct.side_chat_of_room_id IS NOT NULL
                      AND parent.direct_agent_actor_id IS NOT NULL
                      AND (
                        direct.side_chat_kind='standard'
                        OR (
                          parent.direct_agent_actor_id=registration.actor_id
                          AND parent.direct_human_actor_id=direct.owner_human_actor_id
                        )
                      )
                    )
                  )
            ) THEN 'direct' ELSE 'collaboration' END
        ELSE NULL
    END,
    membership.membership_epoch_id,sqlc.narg(document_id)::text,
    sqlc.arg(target_residency)::text
FROM agent_registrations registration
LEFT JOIN active_room_members membership
  ON membership.actor_id=registration.actor_id
 AND membership.tenant_id=registration.tenant_id
 AND membership.room_id=sqlc.narg(room_id)::text
WHERE registration.agent_management_id=sqlc.arg(agent_management_id)::text
  AND registration.status='active'
  AND (
      (
          sqlc.arg(context_kind)::text='meta'
          AND sqlc.narg(task_id)::text IS NULL
          AND sqlc.narg(document_id)::text IS NULL
          AND sqlc.narg(room_id)::text IS NOT NULL
          AND membership.membership_epoch_id IS NOT NULL
          AND NOT EXISTS (
              SELECT 1 FROM work_item_room_links link
              JOIN work_items item ON item.id=link.work_item_id AND item.tenant_id=link.tenant_id
              WHERE link.tenant_id=registration.tenant_id
                AND link.room_id=sqlc.narg(room_id)::text
                AND link.link_type='work' AND item.kind='task'
          )
      )
      OR (
          sqlc.arg(context_kind)::text='alter_ego'
          AND sqlc.narg(task_id)::text IS NOT NULL
          AND sqlc.narg(room_id)::text IS NULL
          AND sqlc.narg(document_id)::text IS NULL
          AND EXISTS (
              SELECT 1
              FROM work_items item
              JOIN task_execution_generations generation
                ON generation.task_id=item.id
               AND generation.tenant_id=item.tenant_id
               AND generation.generation=item.task_execution_generation
               AND generation.terminal_at IS NULL
              JOIN task_execution_participants participant
                ON participant.task_id=item.id
               AND participant.tenant_id=item.tenant_id
               AND participant.generation=item.task_execution_generation
               AND participant.actor_id=registration.actor_id
               AND participant.agent_management_id=registration.agent_management_id
              LEFT JOIN work_item_room_links work_room
                ON work_room.work_item_id=item.id
               AND work_room.tenant_id=item.tenant_id
               AND work_room.link_type='work'
              LEFT JOIN rooms room
                ON room.id=work_room.room_id
               AND room.tenant_id=work_room.tenant_id
               AND room.deleted_at IS NULL AND room.deletion_started_at IS NULL
              WHERE item.id=sqlc.narg(task_id)::text
                AND item.tenant_id=registration.tenant_id
                AND item.kind='task'
 AND (work_room.room_id IS NULL OR room.id IS NOT NULL)
                AND item.archived_at IS NULL
                AND item.state<>'resolved'
                AND item.task_execution_generation IS NOT NULL
          )
      )
      OR (
          sqlc.arg(context_kind)::text='document'
          AND sqlc.narg(task_id)::text IS NULL
          AND sqlc.narg(room_id)::text IS NULL
          AND sqlc.narg(document_id)::text IS NOT NULL
          AND (
              document_comment_agent_readable(
                  registration.tenant_id,sqlc.narg(document_id)::text,registration.actor_id
              )
          )
      )
  )
ON CONFLICT DO NOTHING;

-- name: ListAgentPerRoomMetaContextCandidates :many
SELECT registration.tenant_id,registration.actor_id AS agent_actor_id,
       registration.agent_management_id,membership.room_id,
       membership.membership_epoch_id,
       context.context_key AS existing_context_key,
       context.tenant_id AS existing_tenant_id,
       context.agent_actor_id AS existing_agent_actor_id,
       context.agent_management_id AS existing_agent_management_id,
       context.context_kind AS existing_context_kind,
       context.task_id AS existing_task_id,
       context.room_id AS existing_room_id,
       context.membership_epoch_id AS existing_membership_epoch_id
FROM agent_registrations registration
JOIN active_room_members membership
  ON membership.actor_id=registration.actor_id
 AND membership.tenant_id=registration.tenant_id
LEFT JOIN agent_execution_contexts context
  ON context.agent_actor_id=registration.actor_id
 AND context.room_id=membership.room_id
 AND context.context_kind='meta'
 AND context.room_id IS NOT NULL
WHERE registration.actor_id=sqlc.arg(agent_actor_id)::text
  AND registration.agent_management_id IS NOT NULL
  AND registration.status='active'
  AND room_actor_participating(membership.room_id, membership.actor_id)
  AND NOT EXISTS (
      SELECT 1
      FROM public.room_members owner_member
      JOIN public.room_member_states owner_state
        ON owner_state.room_id = owner_member.room_id
       AND owner_state.actor_id = owner_member.actor_id
       AND owner_state.participation_epoch_id = owner_member.membership_epoch_id
       AND owner_state.left_at IS NOT NULL
      WHERE registration.agent_type = 'anotherme'
        AND owner_member.room_id = membership.room_id
        AND owner_member.tenant_id = membership.tenant_id
        AND owner_member.actor_id = registration.represented_human_actor_id
  )
  AND NOT EXISTS (
      SELECT 1
      FROM work_item_room_links work_link
      JOIN work_items task
        ON task.id=work_link.work_item_id
       AND task.tenant_id=work_link.tenant_id
       AND task.kind='task'
      WHERE work_link.room_id=membership.room_id
        AND work_link.tenant_id=membership.tenant_id
        AND work_link.link_type='work'
  )
ORDER BY membership.room_id;

-- name: ListAgentPerRoomMetaContextCandidatesForRooms :many
SELECT registration.tenant_id,registration.actor_id AS agent_actor_id,
       registration.agent_management_id,membership.room_id,
       membership.membership_epoch_id,
       context.context_key AS existing_context_key,
       context.tenant_id AS existing_tenant_id,
       context.agent_actor_id AS existing_agent_actor_id,
       context.agent_management_id AS existing_agent_management_id,
       context.context_kind AS existing_context_kind,
       context.task_id AS existing_task_id,
       context.room_id AS existing_room_id,
       context.membership_epoch_id AS existing_membership_epoch_id
FROM agent_registrations registration
JOIN active_room_members membership
  ON membership.actor_id=registration.actor_id
 AND membership.tenant_id=registration.tenant_id
LEFT JOIN agent_execution_contexts context
  ON context.agent_actor_id=registration.actor_id
 AND context.room_id=membership.room_id
 AND context.context_kind='meta'
 AND context.room_id IS NOT NULL
WHERE registration.actor_id=sqlc.arg(agent_actor_id)::text
  AND membership.room_id=ANY(sqlc.arg(room_ids)::text[])
  AND registration.agent_management_id IS NOT NULL
  AND registration.status='active'
  AND room_actor_participating(membership.room_id, membership.actor_id)
  AND NOT EXISTS (
      SELECT 1
      FROM public.room_members owner_member
      JOIN public.room_member_states owner_state
        ON owner_state.room_id = owner_member.room_id
       AND owner_state.actor_id = owner_member.actor_id
       AND owner_state.participation_epoch_id = owner_member.membership_epoch_id
       AND owner_state.left_at IS NOT NULL
      WHERE registration.agent_type = 'anotherme'
        AND owner_member.room_id = membership.room_id
        AND owner_member.tenant_id = membership.tenant_id
        AND owner_member.actor_id = registration.represented_human_actor_id
  )
  AND NOT EXISTS (
      SELECT 1
      FROM work_item_room_links work_link
      JOIN work_items task
        ON task.id=work_link.work_item_id
       AND task.tenant_id=work_link.tenant_id
       AND task.kind='task'
      WHERE work_link.room_id=membership.room_id
        AND work_link.tenant_id=membership.tenant_id
        AND work_link.link_type='work'
  )
ORDER BY membership.room_id;

-- name: UpsertAgentPerRoomMetaContext :execrows
INSERT INTO agent_execution_contexts(
    context_key,tenant_id,agent_actor_id,agent_management_id,
    context_kind,room_id,membership_epoch_id,target_residency
) VALUES(
    sqlc.arg(context_key)::text,sqlc.arg(tenant_id)::text,
    sqlc.arg(agent_actor_id)::text,sqlc.arg(agent_management_id)::text,
    'meta',sqlc.arg(room_id)::text,sqlc.arg(membership_epoch_id)::text,
    'suspended'
)
ON CONFLICT(context_key) DO UPDATE SET
    membership_epoch_id=excluded.membership_epoch_id,
    target_residency='active',
    terminal_reason=NULL,terminated_at=NULL,
    state_revision=agent_execution_contexts.state_revision+1,
    updated_at=clock_timestamp()
WHERE agent_execution_contexts.tenant_id=excluded.tenant_id
  AND agent_execution_contexts.agent_actor_id=excluded.agent_actor_id
  AND agent_execution_contexts.agent_management_id=excluded.agent_management_id
  AND agent_execution_contexts.context_kind='meta'
  AND agent_execution_contexts.task_id IS NULL
  AND agent_execution_contexts.room_id=excluded.room_id
  AND (agent_execution_contexts.terminal_reason IS NULL OR agent_execution_contexts.terminal_reason='context_deleted')
  AND agent_execution_contexts.membership_epoch_id IS DISTINCT FROM excluded.membership_epoch_id
  AND EXISTS (
      SELECT 1 FROM room_members membership
      WHERE membership.room_id=excluded.room_id
        AND membership.actor_id=excluded.agent_actor_id
        AND membership.membership_epoch_id=excluded.membership_epoch_id
  );

-- name: IsAgentExecutionContextRoomAuthorized :one
SELECT EXISTS (
    SELECT 1
    FROM room_members membership
    WHERE membership.tenant_id=sqlc.arg(tenant_id)::text
      AND membership.room_id=sqlc.arg(room_id)::text
      AND membership.actor_id=sqlc.arg(agent_actor_id)::text
      AND membership.membership_epoch_id=sqlc.arg(membership_epoch_id)::text
);

-- name: GetAgentExecutionContext :one
SELECT context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
    task_id, target_residency, next_input_sequence,
    state_revision, room_id, membership_epoch_id, terminal_reason, terminated_at,
    document_id, room_kind, task_archive_suspended, compaction_state,
    prompt_delivery_state, last_claimed_run_id
FROM agent_execution_contexts
WHERE context_key=sqlc.arg(context_key)::text;

-- name: ListRoomChannelsByIDs :many
SELECT r.id, r.channel_kind::text AS channel_kind,
  COALESCE(b.config_json->'capabilities', '[]'::jsonb)::jsonb AS channel_capabilities
FROM rooms r
LEFT JOIN im_channel_bindings b ON b.human_actor_id = r.channel_human_actor_id
  AND b.provider = r.channel_kind AND b.tenant_id = r.tenant_id AND b.enabled
WHERE r.id = ANY(sqlc.arg(room_ids)::text[])
  AND r.channel_kind IS NOT NULL;

-- name: LockMetaContextsForRoomMemberships :exec
-- Meta Contexts are locked in context_key order before any membership write
-- or Room lock.
SELECT context.context_key FROM agent_execution_contexts context
WHERE context.context_kind='meta'
  AND context.agent_actor_id=ANY(sqlc.arg(agent_actor_ids)::text[])
  AND context.room_id=ANY(sqlc.arg(room_ids)::text[])
ORDER BY context.context_key FOR NO KEY UPDATE;

-- name: LockAgentExecutionContext :one
-- Context identity never changes. NO KEY UPDATE serializes state commands
-- without blocking foreign-key KEY SHARE checks during Task Inbox binding.
SELECT context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
    task_id, target_residency, next_input_sequence,
    state_revision, room_id, membership_epoch_id, terminal_reason, terminated_at,
    document_id, room_kind, task_archive_suspended, compaction_state,
    prompt_delivery_state, last_claimed_run_id
FROM agent_execution_contexts
WHERE context_key=sqlc.arg(context_key)::text
FOR NO KEY UPDATE;

-- name: LockAgentExecutionContextForUpdate :one
-- Full FOR UPDATE row lock serializes conditional suspension against concurrent
-- Inbox placements whose FK checks take FOR KEY SHARE on the Context row.
SELECT context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
    task_id, target_residency, next_input_sequence,
    state_revision, room_id, membership_epoch_id, terminal_reason, terminated_at,
    document_id, room_kind, task_archive_suspended, compaction_state
FROM agent_execution_contexts
WHERE context_key=sqlc.arg(context_key)::text
FOR UPDATE;

-- name: MaxWaitingAgentContextInputSequence :one
-- Returns the authoritative maximum input_sequence across claimable queued
-- Runs and unsettled steering inputs for a Context (0 when none wait).
SELECT greatest(
    coalesce((
        SELECT max(input.input_sequence)
        FROM agent_local_runs run
        JOIN agent_local_run_inputs relation
          ON relation.run_id=run.run_id
         AND relation.context_key=run.context_key
        JOIN agent_runtime_inputs input
          ON input.context_key=relation.context_key
         AND input.input_id=relation.input_id
        WHERE run.context_key=sqlc.arg(context_key)::text
          AND run.status='queued'
          AND agent_document_run_claimable(run.run_id,run.context_key)
    ), 0),
    coalesce((
        SELECT max(input.input_sequence)
        FROM agent_runtime_inputs input
        WHERE input.context_key=sqlc.arg(context_key)::text
          AND input.status='steering'
    ), 0)
)::bigint AS max_input_sequence;

-- name: ListWaitingAgentContextInputIDs :many
-- Returns the authoritative set of input_ids currently visible across
-- claimable queued Runs and unsettled steering inputs for a Context.
SELECT input_id::text AS input_id
FROM (
    SELECT relation.input_id, input.input_sequence
    FROM agent_local_runs run
    JOIN agent_local_run_inputs relation
      ON relation.run_id=run.run_id
     AND relation.context_key=run.context_key
    JOIN agent_runtime_inputs input
      ON input.context_key=relation.context_key
     AND input.input_id=relation.input_id
    WHERE run.context_key=sqlc.arg(context_key)::text
      AND run.status='queued'
      AND agent_document_run_claimable(run.run_id,run.context_key)
    UNION
    SELECT input.input_id, input.input_sequence
    FROM agent_runtime_inputs input
    WHERE input.context_key=sqlc.arg(context_key)::text
      AND input.status='steering'
) waiting
ORDER BY input_sequence, input_id;

-- name: ListQueuedAgentLocalRunSourceInboxHints :many
-- Unlocked pre-lock hint read of source inbox metadata for queued Runs of a
-- Context so lockInboxContext pre-locks memberships in canonical lock order.
SELECT input.source_inbox_id,
       input.payload
FROM agent_local_runs run
JOIN agent_local_run_inputs relation
  ON relation.run_id=run.run_id
 AND relation.context_key=run.context_key
JOIN agent_runtime_inputs input
  ON input.context_key=relation.context_key
 AND input.input_id=relation.input_id
WHERE run.context_key=sqlc.arg(context_key)::text
  AND run.status='queued'
  AND agent_document_run_claimable(run.run_id,run.context_key)
ORDER BY input.input_sequence;

-- name: LockQueuedAgentLocalRunsForContext :many
-- Locks claimable queued Runs in run_id order so concurrent Inbox coalescing
-- (which uses FOR NO KEY UPDATE SKIP LOCKED) either commits before this lock
-- or starts a separate queued Run for newer messages.
SELECT run.run_id,
       coalesce(run.status_room_id, '')::text AS status_room_id,
       coalesce(run.visibility_kind, '')::text AS visibility_kind
FROM agent_local_runs run
WHERE run.context_key=sqlc.arg(context_key)::text
  AND run.status='queued'
  AND agent_document_run_claimable(run.run_id,run.context_key)
ORDER BY run.run_id
FOR NO KEY UPDATE;

-- name: ListAgentLocalRunFreshnessByRunIDs :many
-- Computes the newest input timestamp, highest input_sequence, and exact
-- input_id membership for each locked queued Run (including inputs coalesced
-- by place_agent_inbox_input) so fresh or out-of-order committed messages are
-- never failed alongside an older snapshot batch.
SELECT run.run_id,
       greatest(
           run.created_at,
           coalesce(max(input.created_at), run.created_at)
       )::timestamptz AS latest_input_at,
       coalesce(max(input.input_sequence), 0)::bigint AS max_input_sequence,
       coalesce(
           array_agg(relation.input_id ORDER BY relation.input_id)
               FILTER (WHERE relation.input_id IS NOT NULL),
           ARRAY[]::text[]
       )::text[] AS input_ids
FROM agent_local_runs run
LEFT JOIN agent_local_run_inputs relation
  ON relation.run_id=run.run_id
 AND relation.context_key=run.context_key
LEFT JOIN agent_runtime_inputs input
  ON input.context_key=relation.context_key
 AND input.input_id=relation.input_id
WHERE run.context_key=sqlc.arg(context_key)::text
  AND run.status='queued'
  AND run.run_id=ANY(sqlc.arg(run_ids)::text[])
GROUP BY run.run_id, run.created_at
ORDER BY run.run_id;

-- name: SettleUnavailableAgentRuntimeSteerInput :execrows
UPDATE agent_runtime_inputs
SET status='handled',
    selection_result=sqlc.arg(selection_result)::jsonb,
    steer_outcome='uncertain',
    updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text
  AND input_id=sqlc.arg(input_id)::text
  AND status='steering';

-- name: SummarizeAgentContextWaitingWork :one
-- Counts remaining claimable queued Runs, running Runs, and unsettled steering
-- groups for a Context and reports the earliest freshness timestamp among
-- non-running waiting work alongside PostgreSQL's own clock_timestamp().
WITH remaining_queued AS (
    SELECT greatest(
        run.created_at,
        coalesce(max(input.created_at), run.created_at)
    )::timestamptz AS latest_at
    FROM agent_local_runs run
    LEFT JOIN agent_local_run_inputs relation
      ON relation.run_id=run.run_id
     AND relation.context_key=run.context_key
    LEFT JOIN agent_runtime_inputs input
      ON input.context_key=relation.context_key
     AND input.input_id=relation.input_id
    WHERE run.context_key=sqlc.arg(context_key)::text
      AND run.status='queued'
      AND agent_document_run_claimable(run.run_id,run.context_key)
    GROUP BY run.run_id, run.created_at
),
remaining_steers AS (
    SELECT max(input.created_at)::timestamptz AS latest_at
    FROM agent_runtime_inputs input
    WHERE input.context_key=sqlc.arg(context_key)::text
      AND input.status='steering'
    GROUP BY coalesce(input.steer_group_id, input.input_id)
),
remaining_running AS (
    SELECT count(*)::bigint AS cnt
    FROM agent_local_runs run
    WHERE run.context_key=sqlc.arg(context_key)::text
      AND run.status='running'
),
all_waiting AS (
    SELECT latest_at FROM remaining_queued
    UNION ALL
    SELECT latest_at FROM remaining_steers
)
SELECT (
    (SELECT count(*) FROM all_waiting) + (SELECT cnt FROM remaining_running)
)::bigint AS waiting_count,
(SELECT min(latest_at) FROM all_waiting)::timestamptz AS earliest_latest_at,
clock_timestamp()::timestamptz AS now_at;

-- name: SuspendAgentExecutionContextIfActive :execrows
UPDATE agent_execution_contexts
SET target_residency='suspended',
    task_archive_suspended=false,
    state_revision=state_revision+1,
    updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text
  AND target_residency<>'suspended'
  AND terminal_reason IS NULL;

-- name: ListAgentExecutionContextsByManagementID :many
SELECT context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
    task_id, target_residency, next_input_sequence,
    state_revision, room_id, membership_epoch_id, terminal_reason, terminated_at,
    document_id, room_kind, task_archive_suspended, compaction_state,
    prompt_delivery_state, last_claimed_run_id
FROM agent_execution_contexts
WHERE agent_management_id=sqlc.arg(agent_management_id)::text
ORDER BY context_key;

-- name: ListRuntimeAgentExecutionContexts :many
SELECT context.context_key, context.tenant_id, context.agent_actor_id,
    context.agent_management_id, context.context_kind, context.task_id,
    context.target_residency, context.next_input_sequence,
    context.state_revision, context.room_id,
    context.membership_epoch_id, context.terminal_reason, context.terminated_at,
    context.document_id, context.room_kind, context.task_archive_suspended,
    context.compaction_state, context.prompt_delivery_state,
    context.last_claimed_run_id
FROM agent_execution_contexts context
WHERE NOT EXISTS (
    SELECT 1
    FROM agent_registrations registration
    WHERE registration.tenant_id=context.tenant_id
      AND registration.actor_id=context.agent_actor_id
      AND registration.status IN ('archived','revoked')
)
ORDER BY context.context_key;

-- name: ListRuntimeAgentExecutionContextsByManagementID :many
-- A revoked Agent's Contexts stay listed: Agent Service enumerates them to
-- stop and remove them after TeamHub revoked the Agent.
SELECT context.context_key, context.tenant_id, context.agent_actor_id,
    context.agent_management_id, context.context_kind, context.task_id,
    context.target_residency, context.next_input_sequence,
    context.state_revision, context.room_id,
    context.membership_epoch_id, context.terminal_reason, context.terminated_at,
    context.document_id, context.room_kind, context.task_archive_suspended,
    context.compaction_state, context.prompt_delivery_state,
    context.last_claimed_run_id
FROM agent_execution_contexts context
WHERE context.agent_management_id=sqlc.arg(agent_management_id)::text
ORDER BY context.context_key;

-- name: LockOpenAgentExecutionContextsForAgentRevocation :many
-- One ordered pass over every Context the deletion touches: open Contexts it
-- terminates, plus the meta Contexts membership revocation suspends in its
-- Rooms (LockMetaContextsForRoomMemberships), terminal or not.
SELECT context.context_key
FROM agent_execution_contexts context
WHERE context.tenant_id=sqlc.arg(tenant_id)::text
  AND context.agent_actor_id=sqlc.arg(agent_actor_id)::text
  AND (
    context.terminal_reason IS NULL
    OR (context.context_kind='meta'
        AND context.room_id=ANY(sqlc.arg(room_ids)::text[]))
  )
ORDER BY context.context_key
FOR UPDATE;

-- name: TerminateOpenAgentExecutionContextsForAgentRevocation :many
UPDATE agent_execution_contexts
SET target_residency='suspended',
    terminal_reason='context_deleted',
    terminated_at=clock_timestamp(),
    state_revision=state_revision+1,
    updated_at=clock_timestamp()
WHERE tenant_id=sqlc.arg(tenant_id)::text
  AND agent_actor_id=sqlc.arg(agent_actor_id)::text
  AND terminal_reason IS NULL
RETURNING context_key;

-- name: SetAgentExecutionContextCompactionState :execrows
UPDATE agent_execution_contexts
SET compaction_state=sqlc.narg(compaction_state)::jsonb,
    updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text
  AND terminal_reason IS NULL
  AND (
      sqlc.narg(expected_session_revision)::bigint IS NULL
      OR session_revision=sqlc.narg(expected_session_revision)::bigint
  );

-- name: SetAgentExecutionContextPromptDeliveryState :execrows
UPDATE agent_execution_contexts
SET prompt_delivery_state=sqlc.narg(prompt_delivery_state)::jsonb,
    updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text
  AND terminal_reason IS NULL
  AND (
      sqlc.narg(expected_session_revision)::bigint IS NULL
      OR session_revision=sqlc.narg(expected_session_revision)::bigint
  );

-- name: SetAgentExecutionContextResidency :execrows
UPDATE agent_execution_contexts
SET target_residency=sqlc.arg(target_residency)::text,
    task_archive_suspended=false,
    state_revision=state_revision+1,
    updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text
  AND state_revision=sqlc.arg(expected_revision)::bigint
  AND (
      sqlc.arg(target_residency)::text<>'active'
      OR terminal_reason IS NULL
  )
  AND (
      sqlc.arg(target_residency)::text<>'active'
      OR context_kind<>'alter_ego'
      OR EXISTS (
          SELECT 1
          FROM work_items item
          JOIN task_execution_generations generation
            ON generation.task_id=item.id
           AND generation.tenant_id=item.tenant_id
           AND generation.generation=item.task_execution_generation
           AND generation.terminal_at IS NULL
          JOIN task_execution_participants participant
            ON participant.task_id=item.id
           AND participant.tenant_id=item.tenant_id
           AND participant.generation=item.task_execution_generation
           AND participant.actor_id=agent_execution_contexts.agent_actor_id
           AND participant.agent_management_id=agent_execution_contexts.agent_management_id
          JOIN work_item_room_links work_room
            ON work_room.work_item_id=item.id
           AND work_room.tenant_id=item.tenant_id
           AND work_room.link_type='work'
          JOIN rooms room
            ON room.id=work_room.room_id
           AND room.tenant_id=work_room.tenant_id
           AND room.deleted_at IS NULL
          WHERE item.id=agent_execution_contexts.task_id
            AND item.tenant_id=agent_execution_contexts.tenant_id
            AND item.kind='task'
            AND item.archived_at IS NULL
            AND item.state<>'resolved'
            AND item.task_execution_generation IS NOT NULL
      )
  )
  AND (
      sqlc.arg(target_residency)::text<>'active'
      OR context_kind<>'document'
      OR document_comment_agent_readable(
          agent_execution_contexts.tenant_id,
          agent_execution_contexts.document_id,
          agent_execution_contexts.agent_actor_id
      )
  );

-- name: DeleteAgentExecutionContext :execrows
DELETE FROM agent_execution_contexts context
WHERE context.context_key=sqlc.arg(context_key)::text
  AND context.state_revision=sqlc.arg(expected_revision)::bigint
  AND (
      context.context_kind<>'meta'
      OR NOT EXISTS (
          SELECT 1
          FROM agent_registrations registration
          WHERE registration.actor_id=context.agent_actor_id
            AND registration.tenant_id=context.tenant_id
            AND registration.agent_management_id=context.agent_management_id
            AND registration.status='active'
      )
  );

-- name: GetAgentExecutionContextRuntimeEventCount :one
SELECT count(*)::bigint
FROM agent_runtime_status_events event
JOIN agent_local_runs run ON run.run_id=event.local_run_id
WHERE run.context_key=sqlc.arg(context_key)::text;

-- name: ListRetirableWorkRoomPerRoomMetaContexts :many
SELECT context.context_key
FROM agent_execution_contexts context
WHERE context.agent_actor_id=sqlc.arg(agent_actor_id)::text
  AND context.context_kind='meta'
  AND context.room_id IS NOT NULL
  AND context.terminal_reason IS NULL
  AND EXISTS (
      SELECT 1
      FROM work_item_room_links work_link
      JOIN work_items task
        ON task.id=work_link.work_item_id
       AND task.tenant_id=work_link.tenant_id
       AND task.kind='task'
      WHERE work_link.room_id=context.room_id
        AND work_link.tenant_id=context.tenant_id
        AND work_link.link_type='work'
  )
ORDER BY context.context_key;

-- name: TerminateWorkRoomPerRoomMetaContext :one
UPDATE agent_execution_contexts
SET target_residency='suspended',
    terminal_reason='context_deleted',
    terminated_at=clock_timestamp(),
    state_revision=state_revision+1,
    updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text
  AND context_kind='meta'
  AND terminal_reason IS NULL
RETURNING context_key;

-- name: ListUnfinishedAgentContextLocalRuns :many
SELECT run_id FROM agent_local_runs
WHERE context_key=sqlc.arg(context_key)::text
  AND status IN ('queued','running')
ORDER BY run_id;

-- name: SettleAgentContextInputsForContextDeletion :execrows
UPDATE agent_runtime_inputs
SET status='handled',
    selection_result=jsonb_build_object(
        'selected','discard','reason','context_deleted'
    ),
    steer_outcome='uncertain',
    updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text
  AND status='steering';

-- name: TerminateAgentExecutionContextForDeletion :one
UPDATE agent_execution_contexts
SET target_residency='suspended',
    terminal_reason='context_deleted',
    terminated_at=clock_timestamp(),
    state_revision=state_revision+1,
    updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text
  AND state_revision=sqlc.arg(expected_revision)::bigint
  AND terminal_reason IS NULL
RETURNING context_key;

-- name: DeleteAgentLocalRunInputsByContext :execrows
DELETE FROM agent_local_run_inputs
WHERE context_key=sqlc.arg(context_key)::text;

-- name: AcquireAgentRuntimeAdvisoryLock :exec
SELECT pg_advisory_xact_lock(hashtextextended(sqlc.arg(lock_key)::text,0));

-- name: GetAgentRuntimeInput :one
SELECT *
FROM agent_runtime_inputs
WHERE context_key=sqlc.arg(context_key)::text
  AND input_id=sqlc.arg(input_id)::text;

-- name: InsertAgentRuntimeInput :one
-- The global input sequence orders a Context's inputs without a per-Context
-- counter, so Message transactions queue inputs without the Context lock.
INSERT INTO agent_runtime_inputs(
    context_key,input_id,payload,payload_hash,source_kind,
    source_message_id,source_inbox_id,status,selection_result,
    steer_group_id,local_run_id,steer_outcome
) VALUES(
    sqlc.arg(context_key)::text,sqlc.arg(input_id)::text,
    sqlc.arg(payload)::jsonb,
    sqlc.arg(payload_hash)::bytea,sqlc.arg(source_kind)::text,
    sqlc.narg(source_message_id)::text,sqlc.narg(source_inbox_id)::text,
    sqlc.arg(status)::text,sqlc.narg(selection_result)::jsonb,
    sqlc.narg(steer_group_id)::text,sqlc.narg(local_run_id)::text,
    sqlc.narg(steer_outcome)::text
)
RETURNING input_sequence;

-- The returned state lets the Agent Service update its Context record without
-- reading it again.
-- name: ActivateAgentExecutionContextForInput :one
UPDATE agent_execution_contexts
SET next_input_sequence=greatest(next_input_sequence,sqlc.arg(input_sequence)::bigint),
    target_residency='active',
    state_revision=state_revision+1,updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text
  AND terminal_reason IS NULL AND NOT task_archive_suspended
  AND (context_kind<>'alter_ego' OR EXISTS (
    SELECT 1 FROM work_items item WHERE item.id=agent_execution_contexts.task_id
      AND item.tenant_id=agent_execution_contexts.tenant_id AND item.archived_at IS NULL))
RETURNING state_revision,target_residency,next_input_sequence;

-- Document Comment enqueue must not wake the Agent until the comment
-- generation is active. Room/Meta use ActivateAgentExecutionContextForInput.
-- name: RecordAgentDocumentCommentContextInput :exec
UPDATE agent_execution_contexts
SET next_input_sequence=greatest(next_input_sequence,sqlc.arg(input_sequence)::bigint),
    state_revision=state_revision+1,updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text
  AND context_kind='document';

-- name: RecordAgentExecutionContextClaimedRun :exec
-- A claim advances the Context revision and records the latest input and Run
-- the Context has taken up.
UPDATE agent_execution_contexts
SET next_input_sequence=greatest(next_input_sequence,coalesce((
        SELECT max(input.input_sequence) FROM agent_local_run_inputs relation
        JOIN agent_runtime_inputs input ON input.context_key=relation.context_key AND input.input_id=relation.input_id
        WHERE relation.run_id=sqlc.arg(run_id)::text),0)),
    last_claimed_run_id=sqlc.arg(run_id)::text,
    state_revision=state_revision+1,updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text;

-- name: AgentLocalRunClaimContext :one
SELECT EXISTS(
    SELECT 1 FROM agent_runtime_inputs
    WHERE context_key=sqlc.arg(context_key)::text AND input_sequence<sqlc.arg(input_sequence)::bigint
)::boolean AS continues_context,
    CASE
        WHEN sqlc.arg(reclaimed)::boolean THEN agent_local_run_serves_chat(sqlc.arg(run_id)::text)
        ELSE false
    END::boolean AS serves_chat,
    CASE
        WHEN sqlc.arg(reclaimed)::boolean THEN agent_local_run_is_background_only(sqlc.arg(run_id)::text)
        ELSE false
    END::boolean AS background_only;

-- name: BumpAgentExecutionContextStateRevision :one
UPDATE agent_execution_contexts
SET state_revision=state_revision+1,updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text
RETURNING state_revision;

-- name: SuspendPerRoomMetaContextForMembershipRevocation :one
UPDATE agent_execution_contexts
SET target_residency='suspended',
    state_revision=state_revision+1,
    updated_at=clock_timestamp()
WHERE agent_actor_id=sqlc.arg(agent_actor_id)::text
  AND context_kind='meta'
  AND room_id=sqlc.arg(room_id)::text
  AND membership_epoch_id=sqlc.arg(membership_epoch_id)::text
RETURNING context_key;

-- name: TerminatePerRoomMetaContextForRoomDeletion :one
UPDATE agent_execution_contexts
SET target_residency='suspended',
    terminal_reason='room_deleted',
    terminated_at=clock_timestamp(),
    state_revision=state_revision+1,
    updated_at=clock_timestamp()
WHERE agent_actor_id=sqlc.arg(agent_actor_id)::text
  AND context_kind='meta'
  AND room_id=sqlc.arg(room_id)::text
  AND membership_epoch_id=sqlc.arg(membership_epoch_id)::text
  AND terminal_reason IS NULL
RETURNING context_key;

-- name: SuspendAlterEgoContextsForTaskTerminal :many
UPDATE agent_execution_contexts
SET target_residency='suspended',
    state_revision=state_revision+1,
    updated_at=clock_timestamp()
WHERE context_kind='alter_ego'
  AND task_id=sqlc.arg(task_id)::text
  AND target_residency='active'
RETURNING context_key;

-- name: SettleAgentContextInputsForTaskTerminal :execrows
UPDATE agent_runtime_inputs
SET status='handled',
    selection_result=jsonb_build_object(
        'selected','discard','reason','task_terminal'
    ),
    steer_outcome='uncertain',
    updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text
  AND status='steering';

-- name: LockAgentRuntimeSteerInputs :many
SELECT *
FROM agent_runtime_inputs
WHERE context_key=sqlc.arg(context_key)::text
  AND steer_group_id=sqlc.arg(steer_group_id)::text
  AND status='steering'
ORDER BY input_sequence
FOR UPDATE;

-- name: ListAgentRuntimeSteeringInputs :many
SELECT *
FROM agent_runtime_inputs
WHERE context_key=sqlc.arg(context_key)::text
  AND status='steering'
ORDER BY input_sequence
FOR UPDATE;

-- name: AssignAgentRuntimeSteerInput :execrows
UPDATE agent_runtime_inputs
SET local_run_id=sqlc.arg(local_run_id)::text,
    updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text
  AND input_id=sqlc.arg(input_id)::text
  AND status='steering'
  AND steer_group_id=sqlc.arg(steer_group_id)::text;

-- name: GetAgentContextActiveExternalTaint :one
SELECT agent_context_active_external_taint(sqlc.arg(context_key)::text)::jsonb AS external_taint;

-- name: DoesAgentLocalRunMatchInbox :one
SELECT agent_local_run_matches_inbox(sqlc.arg(run_id)::text, sqlc.arg(inbox_id)::text)::boolean;

-- name: GetMessageSteerSafety :one
SELECT message_kind, delivery_mode, human_waiting, external_trigger, external_non_owner, author_actor_id
FROM messages
WHERE id = sqlc.arg(message_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: CanAgentActorSteerRun :one
SELECT agent_actor_can_steer_run(
    sqlc.arg(tenant_id)::text,
    sqlc.arg(context_key)::text,
    sqlc.arg(run_id)::text,
    sqlc.arg(actor_id)::text
)::boolean;

-- name: CompleteAgentRuntimeSteerInput :execrows
UPDATE agent_runtime_inputs
SET status='handled',selection_result=sqlc.arg(selection_result)::jsonb,
    steer_outcome=sqlc.narg(steer_outcome)::text,
    local_run_id=sqlc.arg(local_run_id)::text,
    updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text
  AND input_id=sqlc.arg(input_id)::text
  AND status='steering'
  AND steer_group_id=sqlc.arg(steer_group_id)::text;

-- name: SettleUncertainAgentRuntimeSteerInput :execrows
UPDATE agent_runtime_inputs
SET status='handled',selection_result=sqlc.arg(selection_result)::jsonb,
    steer_outcome='uncertain',updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text
  AND input_id=sqlc.arg(input_id)::text
  AND status='steering'
  AND steer_group_id=sqlc.arg(steer_group_id)::text;

-- name: DeleteAgentLocalRunInputByMessage :execrows
DELETE FROM agent_local_run_inputs
WHERE context_key=sqlc.arg(context_key)::text
  AND input_id=sqlc.arg(input_id)::text;

-- name: NextAgentLocalRunSteerOrdinal :one
SELECT COALESCE(max(ordinal)+1,0)::bigint
FROM agent_local_run_inputs
WHERE run_id=sqlc.arg(run_id)::text AND relation='steer';

-- name: InsertAgentLocalRunSteerInput :execrows
INSERT INTO agent_local_run_inputs(run_id,context_key,input_id,relation,ordinal)
VALUES(
    sqlc.arg(run_id)::text,sqlc.arg(context_key)::text,
    sqlc.arg(input_id)::text,'steer',sqlc.arg(ordinal)::bigint
)
ON CONFLICT(run_id,input_id) DO NOTHING;

-- name: CreateAgentLocalRun :one
INSERT INTO agent_local_runs(run_id, context_key, status, context_kind, context_id, policy_mode, external_taint)
SELECT
    sqlc.arg(run_id)::text,
    ctx.context_key,
    'queued',
    CASE ctx.context_kind
        WHEN 'meta' THEN 'room'
        WHEN 'alter_ego' THEN 'task'
        WHEN 'document' THEN 'document'
        ELSE NULL
    END,
    CASE ctx.context_kind
        WHEN 'meta' THEN ctx.room_id
        WHEN 'alter_ego' THEN ctx.task_id
        WHEN 'document' THEN ctx.document_id
        ELSE NULL
    END,
    'default',
    COALESCE(
        CASE WHEN ctx.context_kind = 'alter_ego' AND ctx.task_id IS NOT NULL THEN
            (SELECT wi.external_taint
             FROM work_items wi
             WHERE wi.id = ctx.task_id
               AND wi.tenant_id = ctx.tenant_id
               AND wi.external_taint IS NOT NULL
               AND (wi.external_taint->>'tainted')::boolean IS TRUE
             LIMIT 1)
        END,
        (SELECT jsonb_build_object(
                'tainted', true,
                'provider', link.provider,
                'link_id', link.id,
                'asker_external_user_id', link.trigger_external_user_id,
                'asker_display_name', CASE WHEN btrim(link.trigger_display_name) <> '' THEN link.trigger_display_name ELSE link.trigger_external_user_id END,
                'agent_display_name', COALESCE(agent.display_name, '')
            )
         FROM external_conversation_links link
         JOIN actors agent ON agent.id = link.agent_actor_id AND agent.tenant_id = link.tenant_id
         WHERE link.tenant_id = ctx.tenant_id
           AND link.agent_actor_id = ctx.agent_actor_id
           AND link.triggered_by_owner = false
           AND link.muted_at IS NULL
           AND (
               (ctx.context_kind = 'alter_ego' AND ctx.task_id IS NOT NULL AND link.task_id = ctx.task_id)
               OR (ctx.context_kind = 'meta' AND ctx.room_id IS NOT NULL AND link.room_id = ctx.room_id)
           )
         ORDER BY link.updated_at DESC, link.id DESC
         LIMIT 1)
    )
FROM agent_execution_contexts ctx
WHERE ctx.context_key = sqlc.arg(context_key)::text
RETURNING *;

-- name: InsertAgentLocalRunInput :exec
INSERT INTO agent_local_run_inputs(run_id,context_key,input_id,relation,ordinal)
VALUES(
    sqlc.arg(run_id)::text,sqlc.arg(context_key)::text,
    sqlc.arg(input_id)::text,sqlc.arg(relation)::text,sqlc.arg(ordinal)::bigint
);

-- name: GetAgentLocalRun :one
SELECT *
FROM agent_local_runs
WHERE context_key=sqlc.arg(context_key)::text
  AND run_id=sqlc.arg(run_id)::text;

-- name: GetAgentLocalRunReplyDelivered :one
-- Checks whether TeamHub persisted a visible reply from the Run: a
-- conversation Message or decision card attributed to the Run, a queued
-- presentation sequence attributed to the Run, or an unattributed conversation
-- Message, presentation sequence, or emoji Reaction written by the Agent in
-- the Room or its Threads during the Run. A Message the Agent sent with
-- --continuing is an acknowledgement, not the reply, unless the Run also
-- delegated or messaged a background Task for this Context, in which case the
-- visible handoff message counts. Excluding rows attributed to another Run
-- prevents delayed bubbles from an earlier sequence from satisfying this Run.
-- Non-continuing attributed replies exit early on the indexed local_run_id
-- branch without touching the unattributed or delegated-task branches.
WITH target_run AS (
    SELECT run.context_key, run.run_id, run.started_at, run.finished_at,
           context.tenant_id, context.agent_actor_id, context.room_id
    FROM agent_local_runs run
    JOIN agent_execution_contexts context ON context.context_key=run.context_key
    WHERE run.context_key=sqlc.arg(context_key)::text
      AND run.run_id=sqlc.arg(run_id)::text
),
room_scope AS (
    SELECT target_run.room_id AS id
    FROM target_run
    WHERE target_run.room_id IS NOT NULL
    UNION ALL
    SELECT thread.id
    FROM target_run
    JOIN rooms thread
      ON thread.parent_room_id=target_run.room_id
     AND thread.deleted_at IS NULL
    WHERE target_run.room_id IS NOT NULL
)
SELECT (
    EXISTS (
        SELECT 1
        FROM messages message
        WHERE message.local_run_id=target_run.run_id
          AND message.message_kind='conversation'
          AND NOT message.continues
          AND NOT EXISTS (
              SELECT 1
              FROM decisions decision
              WHERE decision.message_id=message.id
                AND decision.kind='search_key'
                AND coalesce(decision.view->>'reason','') IN ('setup_tip','quota_tip')
          )
    )
    OR EXISTS (
        SELECT 1
        FROM agent_presentation_sequences sequence
        WHERE sequence.local_run_id=target_run.run_id
    )
    OR (
        target_run.started_at IS NOT NULL
        AND target_run.room_id IS NOT NULL
        AND EXISTS (
            SELECT 1
            FROM messages message
            WHERE message.tenant_id=target_run.tenant_id
              AND message.author_actor_id=target_run.agent_actor_id
              AND message.message_kind='conversation'
              AND NOT message.continues
              AND message.local_run_id IS NULL
              AND message.created_at>=target_run.started_at
              AND (target_run.finished_at IS NULL OR message.created_at<=target_run.finished_at)
              AND message.room_id IN (SELECT id FROM room_scope)
              AND NOT EXISTS (
                  SELECT 1
                  FROM decisions decision
                  WHERE decision.message_id=message.id
                    AND decision.kind='search_key'
                    AND coalesce(decision.view->>'reason','') IN ('setup_tip','quota_tip')
              )
        )
    )
    OR (
        target_run.started_at IS NOT NULL
        AND target_run.room_id IS NOT NULL
        AND EXISTS (
            SELECT 1
            FROM agent_presentation_sequences sequence
            WHERE sequence.tenant_id=target_run.tenant_id
              AND sequence.agent_actor_id=target_run.agent_actor_id
              AND sequence.local_run_id IS NULL
              AND sequence.created_at>=target_run.started_at
              AND (target_run.finished_at IS NULL OR sequence.created_at<=target_run.finished_at)
              AND sequence.room_id IN (SELECT id FROM room_scope)
        )
    )
    OR (
        target_run.started_at IS NOT NULL
        AND target_run.room_id IS NOT NULL
        AND EXISTS (
            SELECT 1
            FROM message_reactions reaction
            WHERE reaction.tenant_id=target_run.tenant_id
              AND reaction.actor_id=target_run.agent_actor_id
              AND reaction.created_at>=target_run.started_at
              AND (target_run.finished_at IS NULL OR reaction.created_at<=target_run.finished_at)
              AND reaction.room_id IN (SELECT id FROM room_scope)
        )
    )
    OR (
        target_run.started_at IS NOT NULL
        AND (
            EXISTS (
                SELECT 1
                FROM messages message
                WHERE message.local_run_id=target_run.run_id
                  AND message.message_kind='conversation'
                  AND message.continues
            )
            OR (
                target_run.room_id IS NOT NULL
                AND EXISTS (
                    SELECT 1
                    FROM messages message
                    WHERE message.tenant_id=target_run.tenant_id
                      AND message.author_actor_id=target_run.agent_actor_id
                      AND message.message_kind='conversation'
                      AND message.continues
                      AND message.local_run_id IS NULL
                      AND message.created_at>=target_run.started_at
                      AND (target_run.finished_at IS NULL OR message.created_at<=target_run.finished_at)
                      AND message.room_id IN (SELECT id FROM room_scope)
                )
            )
        )
        AND EXISTS (
            SELECT 1
            FROM task_execution_generations generation
            JOIN task_meta_messages task_msg
              ON task_msg.tenant_id=generation.tenant_id
             AND task_msg.task_id=generation.task_id
             AND task_msg.agent_actor_id=generation.result_agent_actor_id
            WHERE generation.tenant_id=target_run.tenant_id
              AND generation.coordinator_context_key=target_run.context_key
              AND task_msg.author_actor_id=target_run.agent_actor_id
              AND task_msg.source='message'
              AND task_msg.created_at>=target_run.started_at
              AND (target_run.finished_at IS NULL OR task_msg.created_at<=target_run.finished_at)
        )
    )
)::boolean AS replied
FROM target_run;

-- name: ListAgentLocalRunReplyInboxes :many
-- The Inboxes that hold a visible reply from the Run, counted as in
-- GetAgentLocalRunReplyDelivered. A reply answers the Inbox of the Room or
-- Thread it is in and the Inbox of each Task whose work Room that is, the
-- inverse of agent_inbox_resource_room. A Run that took up mentions from
-- several Inboxes must answer in each of them. Continuing handoff rooms only
-- check for a delegated Task when they are not already covered by a direct
-- reply, so normal multi-step turns skip task-table scans.
WITH target_run AS (
    SELECT run.context_key, run.run_id, run.started_at, run.finished_at,
           context.tenant_id, context.agent_actor_id, context.room_id
    FROM agent_local_runs run
    JOIN agent_execution_contexts context ON context.context_key=run.context_key
    WHERE run.context_key=sqlc.arg(context_key)::text
      AND run.run_id=sqlc.arg(run_id)::text
      AND context.room_id IS NOT NULL
),
room_scope AS (
    SELECT target_run.room_id AS id
    FROM target_run
    UNION ALL
    SELECT thread.id
    FROM target_run
    JOIN rooms thread
      ON thread.parent_room_id=target_run.room_id
     AND thread.deleted_at IS NULL
),
direct_reply_room AS (
    SELECT message.room_id
    FROM target_run
    JOIN messages message ON message.local_run_id=target_run.run_id
    WHERE message.message_kind='conversation'
      AND NOT message.continues
      AND NOT EXISTS (
          SELECT 1
          FROM decisions decision
          WHERE decision.message_id=message.id
            AND decision.kind='search_key'
            AND coalesce(decision.view->>'reason','') IN ('setup_tip','quota_tip')
      )
    UNION
    SELECT sequence.room_id
    FROM target_run
    JOIN agent_presentation_sequences sequence ON sequence.local_run_id=target_run.run_id
    UNION
    SELECT message.room_id
    FROM target_run
    JOIN messages message
      ON message.tenant_id=target_run.tenant_id
     AND message.author_actor_id=target_run.agent_actor_id
    WHERE target_run.started_at IS NOT NULL
      AND message.message_kind='conversation'
      AND NOT message.continues
      AND message.local_run_id IS NULL
      AND message.created_at>=target_run.started_at
      AND (target_run.finished_at IS NULL OR message.created_at<=target_run.finished_at)
      AND message.room_id IN (SELECT id FROM room_scope)
      AND NOT EXISTS (
          SELECT 1
          FROM decisions decision
          WHERE decision.message_id=message.id
            AND decision.kind='search_key'
            AND coalesce(decision.view->>'reason','') IN ('setup_tip','quota_tip')
      )
    UNION
    SELECT sequence.room_id
    FROM target_run
    JOIN agent_presentation_sequences sequence
      ON sequence.tenant_id=target_run.tenant_id
     AND sequence.agent_actor_id=target_run.agent_actor_id
    WHERE target_run.started_at IS NOT NULL
      AND sequence.local_run_id IS NULL
      AND sequence.created_at>=target_run.started_at
      AND (target_run.finished_at IS NULL OR sequence.created_at<=target_run.finished_at)
      AND sequence.room_id IN (SELECT id FROM room_scope)
    UNION
    SELECT reaction.room_id
    FROM target_run
    JOIN message_reactions reaction
      ON reaction.tenant_id=target_run.tenant_id
     AND reaction.actor_id=target_run.agent_actor_id
    WHERE target_run.started_at IS NOT NULL
      AND reaction.created_at>=target_run.started_at
      AND (target_run.finished_at IS NULL OR reaction.created_at<=target_run.finished_at)
      AND reaction.room_id IN (SELECT id FROM room_scope)
),
continuing_reply_room AS MATERIALIZED (
    SELECT message.room_id
    FROM target_run
    JOIN messages message ON message.local_run_id=target_run.run_id
    WHERE message.message_kind='conversation'
      AND message.continues
      AND message.room_id NOT IN (SELECT room_id FROM direct_reply_room)
    UNION
    SELECT message.room_id
    FROM target_run
    JOIN messages message
      ON message.tenant_id=target_run.tenant_id
     AND message.author_actor_id=target_run.agent_actor_id
    WHERE target_run.started_at IS NOT NULL
      AND message.message_kind='conversation'
      AND message.continues
      AND message.local_run_id IS NULL
      AND message.created_at>=target_run.started_at
      AND (target_run.finished_at IS NULL OR message.created_at<=target_run.finished_at)
      AND message.room_id IN (SELECT id FROM room_scope)
      AND message.room_id NOT IN (SELECT room_id FROM direct_reply_room)
),
reply_room AS (
    SELECT room_id FROM direct_reply_room
    UNION
    SELECT continuing.room_id
    FROM continuing_reply_room continuing
    WHERE CASE
        WHEN EXISTS (SELECT 1 FROM continuing_reply_room) THEN EXISTS (
            SELECT 1
            FROM target_run
            JOIN task_execution_generations generation
              ON generation.tenant_id=target_run.tenant_id
             AND generation.coordinator_context_key=target_run.context_key
            JOIN task_meta_messages task_msg
              ON task_msg.tenant_id=generation.tenant_id
             AND task_msg.task_id=generation.task_id
             AND task_msg.agent_actor_id=generation.result_agent_actor_id
            WHERE target_run.started_at IS NOT NULL
              AND task_msg.author_actor_id=target_run.agent_actor_id
              AND task_msg.source='message'
              AND task_msg.created_at>=target_run.started_at
              AND (target_run.finished_at IS NULL OR task_msg.created_at<=target_run.finished_at)
        )
        ELSE false
    END
)
SELECT (CASE WHEN room.parent_room_id IS NULL THEN 'room:' ELSE 'thread:' END||room.id)::text AS inbox_id
FROM target_run
JOIN rooms room ON room.tenant_id=target_run.tenant_id
WHERE room.id IN (SELECT room_id FROM reply_room)
UNION
SELECT ('task:'||link.work_item_id)::text
FROM target_run
JOIN work_item_room_links link
  ON link.tenant_id=target_run.tenant_id
 AND link.link_type='work'
WHERE link.room_id IN (SELECT room_id FROM reply_room)
ORDER BY inbox_id;

-- name: ListAgentLocalRunInputs :many
SELECT input.*,
       relation.relation AS run_relation,relation.ordinal AS run_ordinal
FROM agent_local_run_inputs relation
JOIN agent_runtime_inputs input
  ON input.context_key=relation.context_key AND input.input_id=relation.input_id
WHERE relation.run_id=sqlc.arg(run_id)::text
ORDER BY relation.relation,relation.ordinal;

-- name: LockNextQueuedAgentLocalRun :one
-- A queued Run that serves a Meta chat goes first; the rest keep arrival order.
SELECT run.*
FROM agent_local_runs run
WHERE run.context_key=sqlc.arg(context_key)::text AND run.status='queued'
  AND (run.claim_not_before IS NULL OR run.claim_not_before<=clock_timestamp())
  AND agent_document_run_claimable(run.run_id,run.context_key)
ORDER BY agent_local_run_serves_chat(run.run_id) DESC,created_at,run_id
LIMIT 1
FOR UPDATE;

-- name: NextClaimableAgentLocalRunID :one
-- Read-only counterpart to LockNextQueuedAgentLocalRun for work-state previews.
SELECT run.run_id
FROM agent_local_runs run
WHERE run.context_key=sqlc.arg(context_key)::text AND run.status='queued'
  AND (run.claim_not_before IS NULL OR run.claim_not_before<=clock_timestamp())
  AND agent_document_run_claimable(run.run_id,run.context_key)
ORDER BY agent_local_run_serves_chat(run.run_id) DESC,created_at,run_id
LIMIT 1;

-- name: LockAgentLocalRunConfiguration :one
SELECT registration.status,
       registration.tenant_id,
       registration.actor_id,
       (registration.pending_runtime_type IS NOT NULL)::boolean AS has_pending_runtime_switch
FROM agent_registrations registration
JOIN agent_execution_contexts context
  ON context.agent_actor_id=registration.actor_id AND context.tenant_id=registration.tenant_id
WHERE context.context_key=$1
FOR SHARE OF registration;

-- name: RecordAgentLocalRunClaimProfileRevision :exec
UPDATE agent_local_runs SET claim_profile_revision=sqlc.arg(profile_revision)::bigint
WHERE run_id=sqlc.arg(run_id)::text;

-- name: GetRunningAgentLocalRun :one
SELECT * FROM agent_local_runs
WHERE context_key=sqlc.arg(context_key)::text AND status='running'
LIMIT 1;

-- name: HasClaimableAgentRun :one
SELECT EXISTS (
    SELECT 1 FROM agent_local_runs run
    WHERE run.context_key=sqlc.arg(context_key)::text AND run.status='queued'
      AND (run.claim_not_before IS NULL OR run.claim_not_before<=clock_timestamp())
      AND agent_document_run_claimable(run.run_id,run.context_key)
)::boolean;

-- name: ClaimAgentLocalRun :one
UPDATE agent_local_runs
SET status='running',epoch=sqlc.arg(epoch)::text,claim_id=sqlc.arg(claim_id)::text,
    claim_configuration_revision=sqlc.arg(claim_configuration_revision)::bigint,
    attempt_count=attempt_count+1,
    claim_not_before=NULL,
    started_at=clock_timestamp(),updated_at=clock_timestamp()
WHERE run_id=sqlc.arg(run_id)::text
  AND context_key=sqlc.arg(context_key)::text
  AND status='queued'
  AND (claim_not_before IS NULL OR claim_not_before<=clock_timestamp())
  AND agent_document_run_claimable(agent_local_runs.run_id,agent_local_runs.context_key)
RETURNING *;

-- name: RequeueAgentLocalRun :execrows
UPDATE agent_local_runs
SET status='queued',epoch=NULL,claim_id=NULL,claim_configuration_revision=NULL,
    started_at=NULL,
    visibility_kind=CASE WHEN visibility_kind='foreground' THEN 'starting' ELSE visibility_kind END,
    queue_ahead=NULL,
    claim_not_before=CASE
        WHEN NOT cancellation_requested
         AND attempt_count>0
         AND agent_local_run_is_background_only(run_id)
        THEN clock_timestamp() + make_interval(
            secs => LEAST(300.0, 30.0 * power(2.0, LEAST(attempt_count - 1, 10)))
        )
        ELSE NULL
    END,
    updated_at=clock_timestamp()
WHERE run_id=sqlc.arg(run_id)::text
  AND context_key=sqlc.arg(context_key)::text
  AND status='running'
  AND epoch=sqlc.arg(epoch)::text;

-- name: TerminateAgentLocalRuns :many
UPDATE agent_local_runs
SET status=sqlc.arg(status)::text,terminal=sqlc.arg(terminal)::jsonb,
    queue_ahead=NULL,
    finished_at=clock_timestamp(),updated_at=clock_timestamp()
WHERE run_id=ANY(sqlc.arg(run_ids)::text[])
  AND status IN ('queued','running')
RETURNING run_id,context_key;

-- name: AgentRuntimeContextHasPendingWork :one
SELECT EXISTS(
    SELECT 1 FROM agent_runtime_inputs
    WHERE context_key=sqlc.arg(context_key)::text AND status='steering'
    UNION ALL
    SELECT 1 FROM agent_local_runs
    WHERE context_key=sqlc.arg(context_key)::text AND status IN ('queued','running')
      AND (status='running' OR claim_not_before IS NULL OR claim_not_before<=clock_timestamp())
)::boolean;

-- name: GetAgentRuntimeSession :one
SELECT context_key, session, session_provider_kind, session_schema_version,
    session_thread_id, session_configuration_revision, session_profile_revision,
    session_revision, session_updated_at
FROM agent_execution_contexts
WHERE context_key=sqlc.arg(context_key)::text AND session IS NOT NULL;

-- name: AdvanceAgentRuntimeSessionProfileRevision :execrows
-- A claim hands the Session a newer profile once.
UPDATE agent_execution_contexts
SET session_profile_revision=sqlc.arg(profile_revision)::bigint,updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text
  AND session IS NOT NULL
  AND session_profile_revision<sqlc.arg(profile_revision)::bigint;

-- name: DeleteAgentRuntimeSessionAtConfigurationRevision :execrows
UPDATE agent_execution_contexts
SET session=NULL,session_provider_kind=NULL,session_schema_version=NULL,
    session_thread_id=NULL,session_configuration_revision=NULL,
    session_profile_revision=NULL,session_revision=0,session_updated_at=NULL,
    compaction_state=NULL,prompt_delivery_state=NULL,last_claimed_run_id=NULL,
    updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text
  AND session IS NOT NULL
  AND session_configuration_revision=sqlc.arg(configuration_revision)::bigint;

-- name: CheckpointAgentRuntimeSession :one
UPDATE agent_execution_contexts
SET session=sqlc.arg(session)::jsonb,
    session_provider_kind=sqlc.arg(provider_kind)::text,
    session_schema_version=sqlc.arg(session_schema_version)::bigint,
    -- A new native thread starts under the profile it was checkpointed with.
    session_profile_revision=CASE
        WHEN session IS NULL OR sqlc.narg(thread_id)::text IS DISTINCT FROM session_thread_id
        THEN sqlc.arg(configuration_revision)::bigint ELSE session_profile_revision END,
    session_thread_id=sqlc.narg(thread_id)::text,
    session_configuration_revision=sqlc.arg(configuration_revision)::bigint,
    session_revision=session_revision+1,
    session_updated_at=clock_timestamp(),
    updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text
  AND session_revision=sqlc.arg(expected_session_revision)::bigint
RETURNING context_key, session, session_provider_kind, session_schema_version,
    session_thread_id, session_configuration_revision, session_profile_revision,
    session_revision, session_updated_at;

-- name: ListPublishedAgentRuntimePresentationEvents :many
SELECT event.*, coalesce(message.room_id, '')::text AS message_room_id
FROM agent_runtime_status_events event
LEFT JOIN messages message ON message.id=event.message_id
WHERE event.local_run_id=sqlc.arg(local_run_id)::text
  AND event.event_ordinal>sqlc.arg(after_ordinal)::bigint
  AND event.event_ordinal<=sqlc.arg(published_through_ordinal)::bigint
ORDER BY event.event_ordinal
LIMIT sqlc.arg(result_limit)::integer;

-- name: ListPublishedRuntimeActivityIDs :many
SELECT event.event_ordinal,event.activity_id::text AS activity_id
FROM agent_runtime_status_events event
WHERE event.local_run_id=sqlc.arg(local_run_id)::text
  AND event.event_ordinal>sqlc.arg(after_ordinal)::bigint
  AND event.event_ordinal<=sqlc.arg(published_through_ordinal)::bigint
  AND event.activity_id IS NOT NULL
ORDER BY event.event_ordinal
LIMIT sqlc.arg(result_limit)::integer;

-- name: ListAgentRuntimeNativeOperationIDs :many
SELECT operation.operation_id::text AS operation_id
FROM agent_local_runs run
CROSS JOIN LATERAL jsonb_object_keys(coalesce(run.usage,'{}'::jsonb)) AS operation(operation_id)
WHERE run.run_id=sqlc.arg(local_run_id)::text
ORDER BY operation.operation_id;

-- name: ListAgentRuntimeNativeTurnIDs :many
SELECT turn.turn_id::text AS turn_id
FROM agent_local_runs run
CROSS JOIN LATERAL unnest(run.turn_ids) AS turn(turn_id)
WHERE run.run_id=sqlc.arg(local_run_id)::text
ORDER BY turn.turn_id;

-- name: GetAgentRuntimeTaskInboxRoom :one
SELECT link.room_id
FROM work_items item
JOIN work_item_room_links link
  ON link.work_item_id=item.id
 AND link.tenant_id=item.tenant_id
 AND link.link_type='work'
WHERE item.id=sqlc.arg(task_id)::text
  AND item.tenant_id=sqlc.arg(tenant_id)::text
  AND item.kind='task'
  AND item.archived_at IS NULL
  AND (
      EXISTS (
          SELECT 1 FROM work_item_assignments assignment
          WHERE assignment.work_item_id=item.id
            AND assignment.tenant_id=item.tenant_id
            AND assignment.actor_id=sqlc.arg(agent_actor_id)::text
      )
      OR EXISTS (
          SELECT 1 FROM task_execution_participants participant
          WHERE participant.task_id=item.id
            AND participant.tenant_id=item.tenant_id
            AND participant.actor_id=sqlc.arg(agent_actor_id)::text
      )
      OR EXISTS (
          SELECT 1
          FROM room_members membership
          WHERE membership.tenant_id=item.tenant_id
            AND membership.room_id=link.room_id
            AND membership.actor_id=sqlc.arg(agent_actor_id)::text
      )
  );

-- name: GetAgentRuntimeThreadInboxParentRoom :one
SELECT thread.parent_room_id::text AS parent_room_id
FROM rooms thread
JOIN active_room_members membership
  ON membership.room_id=thread.parent_room_id
 AND membership.tenant_id=thread.tenant_id
JOIN actors actor
  ON actor.id=membership.actor_id
 AND actor.tenant_id=thread.tenant_id
WHERE thread.id=sqlc.arg(thread_id)::text
  AND thread.tenant_id=sqlc.arg(tenant_id)::text
  AND thread.parent_room_id IS NOT NULL
  AND thread.deletion_started_at IS NULL
  AND thread.deleted_at IS NULL
  AND membership.actor_id=sqlc.arg(agent_actor_id)::text
  AND actor.kind='agent'
  AND (
      EXISTS (
          SELECT 1
          FROM messages root
          WHERE root.id=thread.root_message_id
            AND root.room_id=thread.parent_room_id
            AND root.tenant_id=thread.tenant_id
            AND root.author_actor_id=membership.actor_id
            AND NOT EXISTS (
              SELECT 1 FROM agent_runtime_inputs withdrawn
              WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=root.id
                AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
                AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
            )
      ) OR EXISTS (
          SELECT 1
          FROM room_member_states opened
          WHERE opened.room_id=thread.id
            AND opened.actor_id=membership.actor_id
            AND opened.thread_opened_at IS NOT NULL
      ) OR EXISTS (
          SELECT 1
          FROM messages thread_msg
          WHERE thread_msg.room_id=thread.id
            AND thread_msg.tenant_id=thread.tenant_id
            AND thread_msg.message_kind='conversation'
            AND thread_msg.room_seq IS NOT NULL
            AND (thread_msg.author_actor_id=membership.actor_id OR (thread_msg.mentioned_actor_ids<>'{}' AND membership.actor_id=ANY(thread_msg.mentioned_actor_ids)))
            AND NOT EXISTS (
              SELECT 1 FROM agent_runtime_inputs withdrawn
              WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=thread_msg.id
                AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
                AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
            )
      )
  );

-- name: ResolveAgentRuntimeMetaStatusRoom :one
SELECT coalesce(agent_runtime_meta_status_room_id(sqlc.arg(context_key)::text, sqlc.arg(inbox_id)::text), '')::text AS room_id;

-- name: InsertAgentRuntimePresentationEvent :one
INSERT INTO agent_runtime_status_events(
    local_run_id,event_ordinal,segment_id,command_id,event_type,payload,
    invocation_id,outcome,message_id,activity_id
) VALUES(
    sqlc.arg(local_run_id)::text,sqlc.arg(event_ordinal)::bigint,
    sqlc.arg(segment_id)::text,sqlc.arg(command_id)::text,sqlc.arg(event_type)::text,
    sqlc.arg(payload)::jsonb,sqlc.narg(invocation_id)::text,
    sqlc.narg(outcome)::text,sqlc.narg(message_id)::text,
    sqlc.narg(activity_id)::text
)
RETURNING *;

-- name: GetAgentRuntimePresentationEventByCommand :one
SELECT *
FROM agent_runtime_status_events
WHERE command_id=sqlc.arg(command_id)::text;

-- name: GetAgentRuntimePresentationOutputEvent :one
SELECT *
FROM agent_runtime_status_events
WHERE local_run_id=sqlc.arg(local_run_id)::text
  AND event_type='presentation.output_created'
  AND payload->>'output_id'=sqlc.arg(output_id)::text;

-- name: GetLatestAgentRuntimeActivityEvent :one
SELECT event_type,outcome
FROM agent_runtime_status_events
WHERE local_run_id=sqlc.arg(local_run_id)::text
  AND activity_id=sqlc.arg(activity_id)::text
ORDER BY event_ordinal DESC
LIMIT 1;

-- name: ListAgentRuntimeLocalComputers :many
SELECT *
FROM runtime_local_computers
WHERE status<>'removed'
ORDER BY display_name,computer_id;

-- name: ListAgentRunnerPlacementsOnComputer :many
-- The Agent Runners a Computer should hold: every active Agent its owner placed on it.
SELECT COALESCE(registration.agent_management_id,'')::text AS agent_management_id,
       registration.actor_id,registration.tenant_id,registration.created_by_actor_id,
       registration.represented_human_actor_id,registration.user_artifact_owner_actor_id,
       registration.agent_type,
       COALESCE(registration.local_runtime_type,'')::text AS local_runtime_type,
       registration.runtime_model,registration.runtime_reasoning_effort,
       COALESCE(registration.workspace_grant_id,'')::text AS workspace_grant_id,
       registration.assignment_revision,
       registration.follows_another_me_runtime
FROM agent_registrations registration
JOIN local_computers computer ON computer.computer_id=registration.computer_id
  AND computer.owner_tenant_id=registration.tenant_id
  AND computer.owner_actor_id=COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)
WHERE registration.computer_id=sqlc.arg(computer_id)::text
  AND registration.status='active'
ORDER BY registration.agent_management_id;

-- name: ListOwnedLocalComputers :many
SELECT *
FROM runtime_local_computers
WHERE owner_tenant_id=sqlc.arg(tenant_id)::text
  AND owner_actor_id=sqlc.arg(owner_actor_id)::text
  AND status<>'removed'
ORDER BY computer_id;

-- name: GetAgentRuntimeLocalComputer :one
SELECT *
FROM runtime_local_computers
WHERE computer_id=sqlc.arg(computer_id)::text;

-- name: LockAgentRuntimeLocalComputer :one
SELECT *
FROM runtime_local_computers
WHERE computer_id=sqlc.arg(computer_id)::text
FOR UPDATE;

-- name: InsertAgentRuntimeLocalComputer :one
INSERT INTO runtime_local_computers(
    computer_id,display_name,status,owner_tenant_id,owner_actor_id
) VALUES(
    sqlc.arg(computer_id)::text,sqlc.arg(display_name)::text,'offline',
    sqlc.arg(owner_tenant_id)::text,sqlc.arg(owner_actor_id)::text
)
RETURNING *;

-- name: RotateAgentRuntimeLocalComputerCredential :one
UPDATE runtime_local_computers
SET display_name=sqlc.arg(display_name)::text,
    credential_generation=credential_generation+1,
    status='offline',updated_at=clock_timestamp()
WHERE computer_id=sqlc.arg(computer_id)::text
  AND status<>'removed'
  AND credential_generation<9007199254740991
RETURNING *;

-- name: ObserveAgentRuntimeLocalComputer :one
UPDATE runtime_local_computers
SET display_name=sqlc.arg(display_name)::text,
    status=sqlc.arg(status)::text,
    platform=COALESCE(sqlc.narg(platform)::text,platform),
    runtime_inventory=sqlc.arg(runtime_inventory)::jsonb,
    runtime_diagnostics=sqlc.arg(runtime_diagnostics)::jsonb,
    plugin_inventory=NULL,
    workspace_grants=sqlc.arg(workspace_grants)::jsonb,
    daemon_version=COALESCE(sqlc.narg(daemon_version)::text,daemon_version),
    recommended_version=COALESCE(sqlc.narg(recommended_version)::text,recommended_version),
    last_seen_at=sqlc.arg(last_seen_at)::timestamptz,
    updated_at=clock_timestamp()
WHERE computer_id=sqlc.arg(computer_id)::text AND status<>'removed'
RETURNING *;

-- name: TouchAgentRuntimeLocalComputer :one
UPDATE runtime_local_computers
SET status=sqlc.arg(status)::text,
    runtime_inventory=COALESCE(sqlc.narg(runtime_inventory)::jsonb,runtime_inventory),
    runtime_diagnostics=COALESCE(sqlc.narg(runtime_diagnostics)::jsonb,runtime_diagnostics),
    plugin_inventory=CASE WHEN sqlc.narg(runtime_diagnostics)::jsonb IS NULL
        THEN plugin_inventory ELSE sqlc.narg(plugin_inventory)::jsonb END,
    daemon_version=COALESCE(sqlc.narg(daemon_version)::text,daemon_version),
    recommended_version=COALESCE(sqlc.narg(recommended_version)::text,recommended_version),
    active_operations=CASE WHEN sqlc.arg(status)::text='online'
        THEN COALESCE(sqlc.narg(active_operations)::integer,active_operations) ELSE 0 END,
    last_seen_at=sqlc.arg(last_seen_at)::timestamptz,
    updated_at=clock_timestamp()
WHERE computer_id=sqlc.arg(computer_id)::text AND status<>'removed'
RETURNING *;

-- name: MarkAgentRuntimeLocalComputersOffline :many
UPDATE runtime_local_computers
SET status='offline',active_operations=0,updated_at=clock_timestamp()
WHERE status IN ('online','upgrade_required')
RETURNING *;

-- name: RemoveAgentRuntimeLocalComputer :one
-- A Daemon keeps its identity key across pairings, so the removed Computer
-- frees its Daemon Identity for the next Computer that machine pairs as.
UPDATE runtime_local_computers
SET status='removed',removed_at=clock_timestamp(),updated_at=clock_timestamp(),
    daemon_id=NULL,daemon_public_key=NULL
WHERE computer_id=sqlc.arg(computer_id)::text AND status<>'removed'
RETURNING *;

-- name: PurgeAgentRuntimeLocalComputerEnrollmentsByComputer :exec
DELETE FROM local_computer_enrollments
WHERE requested_computer_id=sqlc.arg(computer_id)::text;

-- name: BindAgentRuntimeLocalComputerDaemonIdentity :one
UPDATE runtime_local_computers
SET daemon_id=sqlc.arg(daemon_id)::text,
    daemon_public_key=sqlc.arg(daemon_public_key)::bytea,
    daemon_identity_version=sqlc.arg(identity_version)::bigint,
    updated_at=clock_timestamp()
WHERE computer_id=sqlc.arg(computer_id)::text
  AND status<>'removed'
  AND (
      daemon_id IS NULL
      OR (
          daemon_id=sqlc.arg(daemon_id)::text
          AND daemon_public_key=sqlc.arg(daemon_public_key)::bytea
          AND daemon_identity_version=sqlc.arg(identity_version)::bigint
      )
  )
RETURNING *;

-- name: LockAgentRuntimeLocalComputerByDaemonID :one
SELECT *
FROM runtime_local_computers
WHERE daemon_id=sqlc.arg(daemon_id)::text
  AND status<>'removed'
FOR UPDATE;

-- name: DeletePendingAgentRuntimeLocalComputerEnrollments :exec
DELETE FROM local_computer_enrollments
WHERE tenant_id=sqlc.arg(tenant_id)::text
  AND owner_actor_id=sqlc.arg(owner_actor_id)::text
  AND exchanged_at IS NULL;

-- name: InsertAgentRuntimeLocalComputerEnrollment :one
INSERT INTO local_computer_enrollments(
    enrollment_id,tenant_id,owner_actor_id,requested_computer_id,
    renews_existing_computer,display_name,redirect_uri,code_challenge,
    authorization_code_hash,expires_at
) VALUES(
    sqlc.arg(enrollment_id)::text,sqlc.arg(tenant_id)::text,
    sqlc.arg(owner_actor_id)::text,sqlc.arg(computer_id)::text,
    sqlc.arg(renews_existing_computer)::boolean,sqlc.arg(display_name)::text,
    sqlc.arg(redirect_uri)::text,sqlc.arg(code_challenge)::text,
    sqlc.arg(authorization_code_hash)::bytea,sqlc.arg(expires_at)::timestamptz
)
RETURNING *;

-- name: LockAgentRuntimeLocalComputerEnrollment :one
SELECT *
FROM local_computer_enrollments
WHERE enrollment_id=sqlc.arg(enrollment_id)::text
FOR UPDATE;

-- name: DeleteAgentRuntimeLocalComputerEnrollment :exec
DELETE FROM local_computer_enrollments
WHERE enrollment_id=sqlc.arg(enrollment_id)::text;

-- name: ConsumeAgentRuntimeLocalComputerEnrollment :one
UPDATE local_computer_enrollments
SET exchanged_at=clock_timestamp(),
    exchanged_generation=sqlc.arg(exchanged_generation)::bigint
WHERE enrollment_id=sqlc.arg(enrollment_id)::text
  AND exchanged_at IS NULL
RETURNING *;

-- name: RequestAgentLocalRunCancellation :execrows
UPDATE agent_local_runs SET cancellation_requested=true,updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text AND run_id=sqlc.arg(run_id)::text AND status IN ('queued','running');

-- name: ClaimAgentLocalRunCancellation :execrows
UPDATE agent_local_runs SET cancellation_requested=true,updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text
  AND run_id=sqlc.arg(run_id)::text
  AND status='running'
  AND NOT cancellation_requested;

-- name: ResetAgentLocalRunCancellation :execrows
UPDATE agent_local_runs SET cancellation_requested=false,updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text
  AND run_id=sqlc.arg(run_id)::text
  AND status='running'
  AND cancellation_requested;

-- name: ListUnconfirmedAgentRuntimeRunInputs :many
SELECT input_id FROM agent_runtime_inputs
WHERE local_run_id=sqlc.arg(local_run_id)::text AND steer_outcome='uncertain'
ORDER BY input_sequence;

-- name: GetAgentLocalRunContextKey :one
SELECT context_key FROM agent_local_runs WHERE run_id=sqlc.arg(run_id)::text;

-- name: RedeliverAgentRuntimeInput :one
-- An empty input ID means the input was not placed again.
SELECT coalesce(redeliver_agent_runtime_input(sqlc.arg(context_key)::text,sqlc.arg(input_id)::text),'')::text AS input_id;

-- name: ListRecentlyUsedAgentExecutionContexts :many
-- Restart restore candidates. An active registration always runs on a Local
-- Computer (agent_registrations_placement_check), the same predicate as
-- ListPresencePreparableContextKeys, so the limit is not spent on Contexts the
-- Agent Service would discard. Keep activation eligibility aligned with
-- SetAgentExecutionContextResidency so terminated Tasks and unreadable
-- Document Contexts are not returned only to fail activation with HTTP 409.
SELECT context.context_key
FROM agent_execution_contexts context
JOIN agent_registrations registration ON registration.agent_management_id=context.agent_management_id
    AND registration.status='active'
CROSS JOIN LATERAL (
    SELECT run.created_at FROM agent_local_runs run
    WHERE run.context_key=context.context_key
    ORDER BY run.created_at DESC, run.run_id DESC
    LIMIT 1
) last
WHERE context.terminal_reason IS NULL
  AND last.created_at > clock_timestamp() - make_interval(secs => sqlc.arg(window_seconds)::integer)
  -- A Room-bound Context whose Agent has left that Room, or was readmitted, is not active.
  AND (context.room_id IS NULL OR EXISTS(SELECT 1 FROM active_room_members membership
    WHERE membership.tenant_id=context.tenant_id AND membership.actor_id=context.agent_actor_id
      AND membership.room_id=context.room_id AND membership.membership_epoch_id=context.membership_epoch_id))
  -- Match SetAgentExecutionContextResidency activation eligibility for alter_ego Contexts.
  AND (
      context.context_kind<>'alter_ego'
      OR EXISTS (
          SELECT 1
          FROM work_items item
          JOIN task_execution_generations generation
            ON generation.task_id=item.id
           AND generation.tenant_id=item.tenant_id
           AND generation.generation=item.task_execution_generation
           AND generation.terminal_at IS NULL
          JOIN task_execution_participants participant
            ON participant.task_id=item.id
           AND participant.tenant_id=item.tenant_id
           AND participant.generation=item.task_execution_generation
           AND participant.actor_id=context.agent_actor_id
           AND participant.agent_management_id=context.agent_management_id
          JOIN work_item_room_links work_room
            ON work_room.work_item_id=item.id
           AND work_room.tenant_id=item.tenant_id
           AND work_room.link_type='work'
          JOIN rooms room
            ON room.id=work_room.room_id
           AND room.tenant_id=work_room.tenant_id
           AND room.deleted_at IS NULL
          WHERE item.id=context.task_id
            AND item.tenant_id=context.tenant_id
            AND item.kind='task'
            AND item.archived_at IS NULL
            AND item.state<>'resolved'
            AND item.task_execution_generation IS NOT NULL
      )
  )
  -- Match SetAgentExecutionContextResidency activation eligibility for document Contexts.
  AND (
      context.context_kind<>'document'
      OR document_comment_agent_readable(
          context.tenant_id,
          context.document_id,
          context.agent_actor_id
      )
  )
ORDER BY last.created_at DESC, context.context_key
LIMIT sqlc.arg(row_limit)::integer;

-- name: IsAgentContextInboxAuthorized :one
SELECT agent_context_can_receive_inbox(sqlc.arg(context_key)::text,sqlc.arg(inbox_id)::text)::boolean;

-- name: SuspendAlterEgoContextsForTaskArchive :many
UPDATE agent_execution_contexts
SET task_archive_suspended=(target_residency='active' OR task_archive_suspended),
    target_residency='suspended',
    state_revision=state_revision+1, updated_at=clock_timestamp()
WHERE context_kind='alter_ego' AND task_id=sqlc.arg(task_id)::text
  AND terminal_reason IS NULL
RETURNING context_key;

-- name: RestoreAlterEgoContextsAfterTaskArchive :many
UPDATE agent_execution_contexts context
SET target_residency='active', task_archive_suspended=false,
    state_revision=state_revision+1, updated_at=clock_timestamp()
WHERE context.task_id=sqlc.arg(task_id)::text AND context.context_kind='alter_ego'
  AND context.task_archive_suspended AND context.target_residency='suspended'
  AND context.terminal_reason IS NULL
  AND EXISTS (
    SELECT 1 FROM work_items item
    JOIN task_execution_generations generation ON generation.task_id=item.id
      AND generation.tenant_id=item.tenant_id AND generation.generation=item.task_execution_generation
      AND generation.terminal_at IS NULL
    JOIN task_execution_participants participant ON participant.task_id=item.id
      AND participant.tenant_id=item.tenant_id AND participant.generation=item.task_execution_generation
      AND participant.actor_id=context.agent_actor_id AND participant.agent_management_id=context.agent_management_id
    JOIN agent_registrations registration ON registration.actor_id=context.agent_actor_id
      AND registration.tenant_id=context.tenant_id AND registration.agent_management_id=context.agent_management_id
      AND registration.status='active'
    LEFT JOIN work_item_room_links link ON link.work_item_id=item.id AND link.tenant_id=item.tenant_id AND link.link_type='work'
    LEFT JOIN rooms room ON room.id=link.room_id AND room.tenant_id=link.tenant_id
      AND room.deleted_at IS NULL AND room.deletion_started_at IS NULL
    WHERE item.id=context.task_id AND item.tenant_id=context.tenant_id AND item.archived_at IS NULL
      AND item.state<>'resolved'
      AND (link.room_id IS NULL OR room.id IS NOT NULL)
  )
RETURNING context.context_key;

-- name: SettleAgentContextInputsForTaskArchive :execrows
UPDATE agent_runtime_inputs
SET status='handled',selection_result=jsonb_build_object('selected','discard','reason','task_archived'),
    steer_outcome='uncertain',
    updated_at=clock_timestamp()
WHERE context_key=sqlc.arg(context_key)::text AND status='steering';

-- name: ListTaskContextMetadata :many
-- One batched read of the current generation serves a Context list. Cross-Agent
-- delegation shares the coordinator's Room directory only when the executing
-- participant belongs to the same Tenant and Sponsor as the coordinator.
SELECT item.id AS task_id,
       item.tenant_id,
       generation.coordinator_context_key,
       generation.spec,
       participant.agent_management_id AS participant_agent_management_id,
       COALESCE(coordinator_reg.agent_management_id, '')::text AS coordinator_agent_management_id,
       COALESCE(
           generation.coordinator_actor_id = participant.actor_id
           OR (
               COALESCE(coordinator_reg.user_artifact_owner_actor_id, coordinator_reg.represented_human_actor_id, coordinator_reg.created_by_actor_id) IS NOT NULL
               AND COALESCE(participant_reg.user_artifact_owner_actor_id, participant_reg.represented_human_actor_id, participant_reg.created_by_actor_id) IS NOT NULL
               AND COALESCE(coordinator_reg.user_artifact_owner_actor_id, coordinator_reg.represented_human_actor_id, coordinator_reg.created_by_actor_id) = COALESCE(participant_reg.user_artifact_owner_actor_id, participant_reg.represented_human_actor_id, participant_reg.created_by_actor_id)
           ),
           false
       )::boolean AS same_sponsor
FROM work_items item
JOIN task_execution_generations generation
  ON generation.task_id=item.id AND generation.tenant_id=item.tenant_id
 AND generation.generation=item.task_execution_generation
JOIN task_execution_participants participant
  ON participant.task_id=item.id AND participant.tenant_id=item.tenant_id
 AND participant.generation=item.task_execution_generation
LEFT JOIN agent_registrations coordinator_reg
  ON coordinator_reg.actor_id=generation.coordinator_actor_id
 AND coordinator_reg.tenant_id=item.tenant_id
LEFT JOIN agent_registrations participant_reg
  ON participant_reg.actor_id=participant.actor_id
 AND participant_reg.tenant_id=item.tenant_id
WHERE item.id = ANY(sqlc.arg(task_ids)::text[]);

-- name: ListAgentContextMessageSteers :many
-- Steers TeamHub queued from Messages for this Context that the Agent
-- Service has not settled yet, in input order.
SELECT * FROM agent_runtime_inputs
WHERE context_key=sqlc.arg(context_key)::text AND status='steering'
  AND selection_result->>'selected' IN ('trusted_inbox_notification','runtime_response')
ORDER BY input_sequence;

-- name: LockAgentServiceEpoch :one
-- Every Runtime write holds the current epoch for its transaction, so a new
-- process start waits for it and then interrupts what it claimed.
SELECT epoch FROM agent_service_epochs
WHERE epoch=sqlc.arg(epoch)::text
FOR KEY SHARE;

-- name: ReplaceAgentServiceEpoch :exec
-- Waits for every Runtime write of the previous epoch to commit.
DELETE FROM agent_service_epochs;

-- name: InsertAgentServiceEpoch :exec
INSERT INTO agent_service_epochs(epoch) VALUES(sqlc.arg(epoch)::text);

-- name: LockAgentContextsForEpochStart :many
-- Contexts holding a Run of an earlier epoch or an unsettled steer, in
-- context_key order, before their Runs.
SELECT context.context_key
FROM agent_execution_contexts context
WHERE EXISTS (
    SELECT 1 FROM agent_local_runs run
    WHERE run.context_key=context.context_key AND run.status='running'
      AND run.epoch IS DISTINCT FROM sqlc.arg(epoch)::text
) OR EXISTS (
    SELECT 1 FROM agent_runtime_inputs input
    WHERE input.context_key=context.context_key AND input.status='steering'
)
ORDER BY context.context_key
FOR NO KEY UPDATE;

-- name: ListAgentContextRunsOfEarlierEpoch :many
SELECT run_id FROM agent_local_runs
WHERE context_key=sqlc.arg(context_key)::text AND status='running'
  AND epoch IS DISTINCT FROM sqlc.arg(epoch)::text
ORDER BY run_id;

-- name: ListAgentContextsWithQueuedWork :many
-- Contexts a newly started process takes up at once: claimable queued Runs and
-- Message steers, however recent.
SELECT DISTINCT waiting.context_key::text AS context_key
FROM (
    SELECT run.context_key FROM agent_local_runs run
    WHERE run.status='queued'
      AND (run.claim_not_before IS NULL OR run.claim_not_before<=clock_timestamp())
    UNION ALL
    SELECT input.context_key FROM agent_runtime_inputs input
    WHERE input.status='steering'
      AND input.selection_result->>'selected' IN ('trusted_inbox_notification','runtime_response')
) waiting
JOIN agent_execution_contexts context ON context.context_key=waiting.context_key AND context.terminal_reason IS NULL
ORDER BY 1
LIMIT 1000;

-- name: GetAgentSteerGroupRun :one
-- The Run a settled steer group became or joined.
SELECT local_run_id::text FROM agent_runtime_inputs
WHERE context_key=sqlc.arg(context_key)::text
  AND steer_group_id=sqlc.arg(steer_group_id)::text
  AND status='handled' AND local_run_id IS NOT NULL
ORDER BY input_sequence
LIMIT 1;

-- name: ExpireRunNativeQuestions :many
UPDATE decisions SET status='expired',finished_at=clock_timestamp()
WHERE request->'runtime'->>'execution_run_ref'=sqlc.arg(run_id)::text
  AND request ? 'runtime' AND status='pending'
  AND request->'runtime'->>'kind'='native_question'
RETURNING message_id;

-- name: LockAgentLocalRunForVisibility :exec
-- Writers that may update a Run's visibility take its Row lock before locking
-- its status Room so Run-before-Room order never inverts.
SELECT 1
FROM agent_local_runs
WHERE run_id=sqlc.arg(run_id)::text
FOR NO KEY UPDATE;

-- name: GetAgentRunStatus :one
-- A Run with a status Room, with the Context facts its events and its
-- agent_run.status_changed Room Event need.
SELECT run.run_id,run.context_key,run.status,run.status_room_id::text AS status_room_id,
       run.created_at,run.updated_at,run.finished_at,run.attempt_count,run.terminal,
       context.tenant_id,context.agent_actor_id,context.task_id,
       actor.kind AS agent_kind,actor.display_name AS agent_display_name,
       coalesce((SELECT max(event.event_ordinal) FROM agent_runtime_status_events event
                 WHERE event.local_run_id=run.run_id),0)::bigint AS event_ordinal,
       COALESCE(CASE WHEN run.status='canceled' THEN left(run.terminal->>'reason',1000) END,'')::text AS stop_reason,
       agent_local_run_replied(run.run_id)::boolean AS replied,
       coalesce(agent_local_run_effective_visibility_kind(run.run_id,run.visibility_kind),'')::text AS visibility_kind,
       coalesce(agent_local_run_queue_ahead(run.run_id),-1)::integer AS queue_ahead,
       coalesce(run.visibility_title,'')::text AS visibility_title
FROM agent_local_runs run
JOIN agent_execution_contexts context ON context.context_key=run.context_key
JOIN actors actor ON actor.id=context.agent_actor_id AND actor.tenant_id=context.tenant_id
WHERE run.run_id=sqlc.arg(run_id)::text AND run.status_room_id IS NOT NULL;

-- name: SetAgentRunStatusRoom :execrows
UPDATE agent_local_runs
SET status_room_id=sqlc.arg(room_id)::text
WHERE run_id=sqlc.arg(run_id)::text AND status_room_id IS NULL;

-- name: SetAgentRunVisibility :execrows
UPDATE agent_local_runs
SET status_room_id=coalesce(status_room_id,sqlc.narg(room_id)::text),
    visibility_kind=CASE
        WHEN sqlc.narg(visibility_kind)::text IS NOT NULL
         AND agent_local_run_visibility_rank(sqlc.narg(visibility_kind)::text) > agent_local_run_visibility_rank(visibility_kind)
        THEN sqlc.narg(visibility_kind)::text
        ELSE visibility_kind
    END,
    queue_ahead=CASE
        WHEN sqlc.narg(visibility_kind)::text = 'foreground' AND agent_local_run_visibility_rank('foreground') > agent_local_run_visibility_rank(visibility_kind)
        THEN NULL
        ELSE queue_ahead
    END,
    visibility_title=CASE
        WHEN sqlc.narg(visibility_title)::text IS NOT NULL
         AND (visibility_title IS NULL OR (sqlc.narg(visibility_kind)::text IS NOT NULL AND agent_local_run_visibility_rank(sqlc.narg(visibility_kind)::text) > agent_local_run_visibility_rank(visibility_kind)))
        THEN sqlc.narg(visibility_title)::text
        ELSE visibility_title
    END,
    updated_at=clock_timestamp()
WHERE run_id=sqlc.arg(run_id)::text
  AND status IN ('queued','running')
  AND (
      (status_room_id IS NULL AND sqlc.narg(room_id)::text IS NOT NULL)
      OR (sqlc.narg(visibility_kind)::text IS NOT NULL AND agent_local_run_visibility_rank(sqlc.narg(visibility_kind)::text) > agent_local_run_visibility_rank(visibility_kind))
      OR (sqlc.narg(visibility_title)::text IS NOT NULL AND visibility_title IS NULL)
  );

-- name: SetAgentRunQueueAhead :execrows
UPDATE agent_local_runs
SET queue_ahead=sqlc.narg(queue_ahead)::integer,
    updated_at=clock_timestamp()
WHERE run_id=sqlc.arg(run_id)::text
  AND status IN ('queued','running')
  AND visibility_kind='starting'
  AND queue_ahead IS DISTINCT FROM sqlc.narg(queue_ahead)::integer;

-- name: PromoteStartingRunToForeground :execrows
UPDATE agent_local_runs
SET visibility_kind='foreground',
    queue_ahead=NULL,
    updated_at=clock_timestamp()
WHERE run_id=sqlc.arg(run_id)::text
  AND status IN ('queued','running')
  AND visibility_kind='starting';

-- name: ResolveAgentRuntimeInputsVisibility :one
WITH classified AS (
    SELECT agent_runtime_input_visibility_kind(input.payload, coalesce(input.source_inbox_id, ''), input.source_kind)::text AS kind,
           CASE
               WHEN agent_runtime_input_visibility_kind(input.payload, coalesce(input.source_inbox_id, ''), input.source_kind) = 'background_callback'
               THEN agent_runtime_input_visibility_title(
                   input.context_key,
                   agent_runtime_input_effective_inbox(input.payload, coalesce(input.source_inbox_id, ''))
               )::text
               ELSE NULL::text
           END AS title
    FROM agent_runtime_inputs input
    WHERE input.context_key=sqlc.arg(context_key)::text
      AND input.input_id=ANY(sqlc.arg(input_ids)::text[])
),
best AS (
    SELECT kind, title
    FROM classified
    ORDER BY agent_local_run_visibility_rank(kind) DESC, (title IS NOT NULL) DESC
    LIMIT 1
)
SELECT coalesce((SELECT kind FROM best), 'starting')::text AS visibility_kind,
       coalesce((SELECT title FROM best), '')::text AS visibility_title;

-- name: LockAgentRunStatusRoom :one
-- Every writer of a Run's events holds its status Room row, so event ordinals
-- and the Room Events announcing them are allocated in one order.
SELECT (deletion_started_at IS NULL AND deleted_at IS NULL)::boolean AS publishable
FROM rooms
WHERE id=sqlc.arg(room_id)::text
FOR NO KEY UPDATE;

-- name: GetAgentRunStatusTail :one
-- The last event of a Run: its ordinal and the segment it belongs to. An
-- output or the stopped event closes its segment.
SELECT event_ordinal,segment_id,
       (event_type='presentation.output_created'
        OR (event_type='status.changed' AND payload->>'status'='stopped'))::boolean AS closes_segment
FROM agent_runtime_status_events
WHERE local_run_id=sqlc.arg(local_run_id)::text
ORDER BY event_ordinal DESC
LIMIT 1;

-- name: CountAgentRunStatusSegments :one
SELECT count(DISTINCT segment_id)::bigint
FROM agent_runtime_status_events
WHERE local_run_id=sqlc.arg(local_run_id)::text;

-- name: ListVisibleRoomRunStatusesForAccount :many
-- Unfinished Runs shown in the Room, canceled ones for a day, and failed ones
-- for 7 days (matching sidebar failed-room retention, including early-failed
-- Meta Runs whose status_room_id was never set) until the same Agent has a
-- newer Run there. Succeeded Runs leave.
WITH room_auth AS MATERIALIZED (
  SELECT room.id AS room_id,
         room.tenant_id
  FROM rooms room
  JOIN actors caller
    ON caller.tenant_id = room.tenant_id
   AND caller.account_id = sqlc.arg(account_id)::text
   AND caller.kind = 'human'
  JOIN active_room_members membership
    ON membership.room_id = collaboration_membership_room_id(room.id)
   AND membership.actor_id = caller.id
   AND room_actor_participating(room.id, caller.id)
  WHERE room.id = sqlc.arg(room_id)::text
    AND room.deleted_at IS NULL
    AND room.deletion_started_at IS NULL
),
-- Two strictly disjoint candidate sets: runs pinned to status_room_id = room
-- (indexed by agent_local_runs_status_room_idx) and early-failed Meta runs
-- with status_room_id IS NULL (only the latest non-thread run per Room Meta
-- context via agent_local_runs_recent_context_idx can be unsuperseded).
candidates AS MATERIALIZED (
  SELECT run.run_id,
         run.status,
         run.created_at,
         run.updated_at,
         run.finished_at,
         run.attempt_count,
         run.terminal,
         run.usage,
         run.visibility_kind,
         run.visibility_title,
         context.agent_actor_id,
         context.tenant_id,
         ra.room_id
  FROM room_auth ra
  JOIN agent_local_runs run
    ON run.status_room_id = ra.room_id
   AND run.status_room_id IS NOT NULL
  JOIN agent_execution_contexts context
    ON context.context_key = run.context_key
   AND context.tenant_id = ra.tenant_id
  WHERE (context.context_kind <> 'meta' OR EXISTS (
          SELECT 1
          FROM active_room_members agent_member
          WHERE agent_member.room_id = context.room_id
            AND agent_member.actor_id = context.agent_actor_id
            AND agent_member.membership_epoch_id = context.membership_epoch_id
        ))
    AND (
      run.status IN ('queued', 'running')
      OR (run.status = 'canceled' AND run.finished_at > clock_timestamp() - interval '24 hours')
      OR (run.status = 'failed' AND run.finished_at > clock_timestamp() - interval '7 days')
    )
  UNION ALL
  SELECT latest_run.run_id,
         latest_run.status,
         latest_run.created_at,
         latest_run.updated_at,
         latest_run.finished_at,
         latest_run.attempt_count,
         latest_run.terminal,
         latest_run.usage,
         latest_run.visibility_kind,
         latest_run.visibility_title,
         context.agent_actor_id,
         context.tenant_id,
         ra.room_id
  FROM room_auth ra
  JOIN active_room_members agent_member
    ON agent_member.room_id = ra.room_id
  JOIN agent_execution_contexts context
    ON context.context_kind = 'meta'
   AND context.room_id = ra.room_id
   AND context.room_id IS NOT NULL
   AND context.agent_actor_id = agent_member.actor_id
   AND context.membership_epoch_id = agent_member.membership_epoch_id
   AND context.tenant_id = ra.tenant_id
  CROSS JOIN LATERAL (
    SELECT run.run_id,
           run.status,
           run.created_at,
           run.updated_at,
           run.finished_at,
           run.attempt_count,
           run.terminal,
           run.usage,
           run.visibility_kind,
           run.visibility_title,
           run.status_room_id
    FROM agent_local_runs run
    WHERE run.context_key = context.context_key
      AND (run.status_room_id IS NULL OR run.status_room_id = ra.room_id)
    ORDER BY run.created_at DESC, run.run_id DESC
    LIMIT 1
  ) latest_run
  WHERE latest_run.status = 'failed'
    AND latest_run.status_room_id IS NULL
    AND latest_run.finished_at > clock_timestamp() - interval '7 days'
)
SELECT candidate.run_id,
       candidate.status,
       candidate.created_at,
       candidate.updated_at,
       candidate.finished_at,
       candidate.attempt_count,
       candidate.terminal,
       candidate.usage,
       candidate.agent_actor_id,
       actor.kind AS agent_kind,
       actor.display_name AS agent_display_name,
       coalesce((SELECT max(event.event_ordinal) FROM agent_runtime_status_events event
                 WHERE event.local_run_id = candidate.run_id), 0)::bigint AS event_ordinal,
       COALESCE(CASE WHEN candidate.status = 'canceled' THEN left(candidate.terminal->>'reason', 1000) END, '')::text AS stop_reason,
       agent_local_run_replied(candidate.run_id)::boolean AS replied,
       coalesce(agent_local_run_effective_visibility_kind(candidate.run_id, candidate.visibility_kind), '')::text AS visibility_kind,
       coalesce(agent_local_run_queue_ahead(candidate.run_id), -1)::integer AS queue_ahead,
       coalesce(candidate.visibility_title, '')::text AS visibility_title
FROM candidates candidate
JOIN actors actor
  ON actor.id = candidate.agent_actor_id
 AND actor.tenant_id = candidate.tenant_id
WHERE candidate.status IN ('queued', 'running')
   OR (candidate.status = 'canceled'
     AND NOT EXISTS (
       SELECT 1
       FROM agent_local_runs newer
       JOIN agent_execution_contexts newer_context
         ON newer_context.context_key = newer.context_key
       WHERE newer.status_room_id = candidate.room_id
         AND newer.status_room_id IS NOT NULL
         AND newer_context.agent_actor_id = candidate.agent_actor_id
         AND (newer.created_at, newer.run_id) > (candidate.created_at, candidate.run_id)
     ))
   OR (candidate.status = 'failed'
     AND NOT EXISTS (
       SELECT 1
       FROM agent_local_runs newer
       JOIN agent_execution_contexts newer_context
         ON newer_context.context_key = newer.context_key
       WHERE newer.status_room_id = candidate.room_id
         AND newer.status_room_id IS NOT NULL
         AND newer_context.agent_actor_id = candidate.agent_actor_id
         AND (newer.created_at, newer.run_id) > (candidate.created_at, candidate.run_id)
     )
     AND NOT EXISTS (
       SELECT 1
       FROM agent_execution_contexts newer_context
       JOIN agent_local_runs newer
         ON newer.context_key = newer_context.context_key
       WHERE newer_context.context_kind = 'meta'
         AND newer_context.room_id = candidate.room_id
         AND newer_context.room_id IS NOT NULL
         AND newer_context.agent_actor_id = candidate.agent_actor_id
         AND newer.status_room_id IS NULL
         AND (newer.created_at, newer.run_id) > (candidate.created_at, candidate.run_id)
     ))
ORDER BY candidate.created_at, candidate.run_id;

-- name: GetRoomRunStatusForAccount :one
SELECT run.run_id,run.context_key,run.status,run.created_at,run.updated_at,run.finished_at,run.attempt_count,run.terminal,
       context.tenant_id,context.agent_actor_id,context.task_id,
       actor.kind AS agent_kind,actor.display_name AS agent_display_name,
       coalesce((SELECT max(event.event_ordinal) FROM agent_runtime_status_events event
                 WHERE event.local_run_id=run.run_id),0)::bigint AS event_ordinal,
       COALESCE(CASE WHEN run.status='canceled' THEN left(run.terminal->>'reason',1000) END,'')::text AS stop_reason,
       agent_local_run_replied(run.run_id)::boolean AS replied,
       coalesce(agent_local_run_effective_visibility_kind(run.run_id,run.visibility_kind),'')::text AS visibility_kind,
       coalesce(agent_local_run_queue_ahead(run.run_id),-1)::integer AS queue_ahead,
       coalesce(run.visibility_title,'')::text AS visibility_title
FROM rooms room
JOIN actors caller ON caller.tenant_id=room.tenant_id
 AND caller.account_id=sqlc.arg(account_id)::text AND caller.kind='human'
JOIN active_room_members membership
  ON membership.room_id=collaboration_membership_room_id(room.id) AND membership.actor_id=caller.id
 AND room_actor_participating(room.id,caller.id)
JOIN agent_local_runs run ON run.run_id=sqlc.arg(run_id)::text
JOIN agent_execution_contexts context ON context.context_key=run.context_key AND context.tenant_id=room.tenant_id
JOIN actors actor ON actor.id=context.agent_actor_id AND actor.tenant_id=context.tenant_id
WHERE room.id=sqlc.arg(room_id)::text
  AND (
    run.status_room_id=room.id
    OR (run.status_room_id IS NULL AND context.context_kind='meta' AND context.room_id=room.id)
  );

-- name: ListRuntimePresentationRunsForAccountByRoom :many
-- At most 100 Runs shown in the Room: unfinished ones first, then finished
-- ones whose sources or published Messages are among the given Messages.
-- With a Run ID, only that Run in any state (including early-failed Meta Runs
-- without a status_room_id).
WITH caller_actor AS MATERIALIZED (
  SELECT caller.id AS actor_id,
         caller.tenant_id
  FROM actors caller
  WHERE caller.account_id = sqlc.arg(account_id)::text
    AND caller.kind = 'human'
),
explicit_run AS (
  SELECT run.run_id,
         run.status,
         run.created_at,
         run.updated_at,
         run.finished_at,
         run.attempt_count,
         run.terminal,
         run.usage,
         run.visibility_kind,
         run.visibility_title,
         run.status_room_id,
         context.tenant_id,
         context.agent_actor_id,
         context.context_kind,
         context.room_id AS context_room_id
  FROM agent_local_runs run
  JOIN agent_execution_contexts context
    ON context.context_key = run.context_key
  WHERE sqlc.arg(run_id)::text <> ''
    AND run.run_id = sqlc.arg(run_id)::text
),
room_auth AS MATERIALIZED (
  SELECT room.id AS room_id,
         room.tenant_id
  FROM rooms room
  JOIN caller_actor caller
    ON caller.tenant_id = room.tenant_id
  JOIN active_room_members membership
    ON membership.room_id = collaboration_membership_room_id(room.id)
   AND membership.actor_id = caller.actor_id
   AND room_actor_participating(room.id, caller.actor_id)
  WHERE room.id = sqlc.arg(room_id)::text
),
target_messages AS MATERIALIZED (
  SELECT msg.id,
         msg.tenant_id,
         msg.room_id,
         msg.author_actor_id,
         msg.local_run_id
  FROM room_auth ra
  CROSS JOIN LATERAL (
    SELECT DISTINCT req.id
    FROM unnest(sqlc.arg(message_ids)::text[]) AS req(id)
    WHERE req.id IS NOT NULL
  ) requested
  JOIN messages msg
    ON msg.id = requested.id
   AND msg.tenant_id = ra.tenant_id
   AND msg.room_id = ra.room_id
  WHERE sqlc.arg(run_id)::text = ''
),
target_message_ids AS (
  SELECT source.room_id,
         source.tenant_id,
         array_agg(source.id) AS ids
  FROM target_messages source
  GROUP BY source.room_id, source.tenant_id
),
candidate_runs AS (
  SELECT er.run_id,
         er.status,
         er.created_at,
         er.updated_at,
         er.finished_at,
         er.attempt_count,
         er.terminal,
         er.usage,
         er.visibility_kind,
         er.visibility_title,
         er.tenant_id,
         er.agent_actor_id
  FROM room_auth ra
  JOIN explicit_run er
    ON er.tenant_id = ra.tenant_id
   AND (
     er.status_room_id = ra.room_id
     OR (er.status_room_id IS NULL AND er.context_kind = 'meta' AND er.context_room_id = ra.room_id)
   )
  WHERE sqlc.arg(run_id)::text <> ''
  UNION ALL
  SELECT run.run_id,
         run.status,
         run.created_at,
         run.updated_at,
         run.finished_at,
         run.attempt_count,
         run.terminal,
         run.usage,
         run.visibility_kind,
         run.visibility_title,
         context.tenant_id,
         context.agent_actor_id
  FROM room_auth ra
  JOIN agent_local_runs run
    ON run.status = 'running'
   AND run.status_room_id = ra.room_id
   AND run.status_room_id IS NOT NULL
  JOIN agent_execution_contexts context
    ON context.context_key = run.context_key
   AND context.tenant_id = ra.tenant_id
  WHERE sqlc.arg(run_id)::text = ''
  UNION ALL
  SELECT run.run_id,
         run.status,
         run.created_at,
         run.updated_at,
         run.finished_at,
         run.attempt_count,
         run.terminal,
         run.usage,
         run.visibility_kind,
         run.visibility_title,
         context.tenant_id,
         context.agent_actor_id
  FROM room_auth ra
  JOIN agent_local_runs run
    ON run.status = 'queued'
   AND run.status_room_id = ra.room_id
   AND run.status_room_id IS NOT NULL
  JOIN agent_execution_contexts context
    ON context.context_key = run.context_key
   AND context.tenant_id = ra.tenant_id
  WHERE sqlc.arg(run_id)::text = ''
  UNION ALL
  SELECT run.run_id,
         run.status,
         run.created_at,
         run.updated_at,
         run.finished_at,
         run.attempt_count,
         run.terminal,
         run.usage,
         run.visibility_kind,
         run.visibility_title,
         context.tenant_id,
         context.agent_actor_id
  FROM target_messages source
  JOIN agent_runtime_inputs input
    ON input.source_message_id = source.id
   AND input.source_message_id IS NOT NULL
  JOIN agent_local_run_inputs relation
    ON relation.context_key = input.context_key
   AND relation.input_id = input.input_id
  JOIN agent_local_runs run
    ON run.run_id = relation.run_id
   AND run.status_room_id = source.room_id
   AND run.status_room_id IS NOT NULL
  JOIN agent_execution_contexts context
    ON context.context_key = run.context_key
   AND context.tenant_id = source.tenant_id
  WHERE sqlc.arg(run_id)::text = ''
  UNION ALL
  SELECT run.run_id,
         run.status,
         run.created_at,
         run.updated_at,
         run.finished_at,
         run.attempt_count,
         run.terminal,
         run.usage,
         run.visibility_kind,
         run.visibility_title,
         context.tenant_id,
         context.agent_actor_id
  FROM target_message_ids tm
  JOIN agent_runtime_inputs input
    ON input.source_kind = 'inbox'
   AND jsonb_typeof(input.payload -> 'invocationMessageIds') = 'array'
   AND (input.payload -> 'invocationMessageIds') ?| tm.ids
  JOIN agent_local_run_inputs relation
    ON relation.context_key = input.context_key
   AND relation.input_id = input.input_id
  JOIN agent_local_runs run
    ON run.run_id = relation.run_id
   AND run.status_room_id = tm.room_id
   AND run.status_room_id IS NOT NULL
  JOIN agent_execution_contexts context
    ON context.context_key = run.context_key
   AND context.tenant_id = tm.tenant_id
  WHERE sqlc.arg(run_id)::text = ''
  UNION ALL
  SELECT run.run_id,
         run.status,
         run.created_at,
         run.updated_at,
         run.finished_at,
         run.attempt_count,
         run.terminal,
         run.usage,
         run.visibility_kind,
         run.visibility_title,
         context.tenant_id,
         context.agent_actor_id
  FROM target_messages message
  JOIN agent_local_runs run
    ON run.run_id = message.local_run_id
   AND run.status_room_id = message.room_id
   AND run.status_room_id IS NOT NULL
  JOIN agent_execution_contexts context
    ON context.context_key = run.context_key
   AND context.tenant_id = message.tenant_id
   AND context.agent_actor_id = message.author_actor_id
  WHERE sqlc.arg(run_id)::text = ''
    AND message.local_run_id IS NOT NULL
),
deduped AS (
  SELECT DISTINCT ON (cand.run_id)
         cand.run_id,
         cand.status,
         cand.created_at,
         cand.updated_at,
         cand.finished_at,
         cand.attempt_count,
         cand.terminal,
         cand.usage,
         cand.visibility_kind,
         cand.visibility_title,
         cand.tenant_id,
         cand.agent_actor_id
  FROM candidate_runs cand
  ORDER BY cand.run_id
),
latest AS (
  SELECT deduped.run_id,
         deduped.status,
         deduped.created_at,
         deduped.updated_at,
         deduped.finished_at,
         deduped.attempt_count,
         deduped.terminal,
         deduped.usage,
         deduped.visibility_kind,
         deduped.visibility_title,
         deduped.tenant_id,
         deduped.agent_actor_id,
         COALESCE(CASE WHEN deduped.status = 'canceled' THEN left(deduped.terminal ->> 'reason', 1000) END, '')::text AS stop_reason
  FROM deduped
  ORDER BY (deduped.status IN ('queued', 'running')) DESC, deduped.created_at DESC, deduped.run_id DESC
  LIMIT 100
)
SELECT latest.run_id,
       latest.status,
       latest.created_at,
       latest.updated_at,
       latest.finished_at,
       latest.attempt_count,
       latest.terminal,
       latest.usage,
       latest.agent_actor_id,
       latest.stop_reason,
       actor.kind AS agent_kind,
       actor.display_name AS agent_display_name,
       coalesce((SELECT max(event.event_ordinal) FROM agent_runtime_status_events event
                 WHERE event.local_run_id = latest.run_id), 0)::bigint AS event_ordinal,
       agent_local_run_replied(latest.run_id)::boolean AS replied,
       coalesce(agent_local_run_effective_visibility_kind(latest.run_id, latest.visibility_kind), '')::text AS visibility_kind,
       coalesce(agent_local_run_queue_ahead(latest.run_id), -1)::integer AS queue_ahead,
       coalesce(latest.visibility_title, '')::text AS visibility_title
FROM latest
JOIN actors actor
  ON actor.id = latest.agent_actor_id
 AND actor.tenant_id = latest.tenant_id
ORDER BY latest.created_at, latest.run_id;

-- name: GetAgentRunStatusForMessage :one
SELECT run.run_id,run.context_key,context.tenant_id,context.agent_actor_id,context.task_id,
       coalesce((SELECT max(event.event_ordinal) FROM agent_runtime_status_events event
                 WHERE event.local_run_id=run.run_id),0)::bigint AS event_ordinal
FROM messages message
JOIN agent_local_runs run ON run.run_id=message.local_run_id AND run.status_room_id IS NOT NULL
JOIN agent_execution_contexts context ON context.context_key=run.context_key
WHERE message.id=sqlc.arg(message_id)::text
  AND message.room_id=sqlc.arg(room_id)::text
  AND message.tenant_id=context.tenant_id
  AND message.author_actor_id=context.agent_actor_id;

-- name: UpsertLocalComputerModelSnapshot :exec
INSERT INTO local_computer_model_snapshots(computer_id,snapshot,host,observed_at,updated_at)
VALUES(sqlc.arg(computer_id)::text,sqlc.arg(snapshot)::jsonb,sqlc.narg(host)::jsonb,
       sqlc.arg(observed_at)::timestamptz,clock_timestamp())
ON CONFLICT (computer_id) DO UPDATE
SET snapshot=EXCLUDED.snapshot,
    host=COALESCE(EXCLUDED.host,local_computer_model_snapshots.host),
    observed_at=EXCLUDED.observed_at,updated_at=EXCLUDED.updated_at;

-- name: DeleteLocalComputerModelSnapshot :exec
DELETE FROM local_computer_model_snapshots
WHERE computer_id=sqlc.arg(computer_id)::text;

-- name: GetLocalComputerModelSnapshot :one
SELECT snapshot,host
FROM local_computer_model_snapshots
WHERE computer_id=sqlc.arg(computer_id)::text;

-- name: ListLocalComputerModelSnapshotsByComputerIDs :many
SELECT computer_id,snapshot
FROM local_computer_model_snapshots
WHERE computer_id = ANY(sqlc.arg(computer_ids)::text[])
ORDER BY computer_id;

-- name: UpsertLocalComputerKitUpdateSnapshot :exec
INSERT INTO local_computer_kit_update_snapshots(computer_id,snapshot,observed_at,updated_at)
VALUES(sqlc.arg(computer_id)::text,sqlc.arg(snapshot)::jsonb,
       sqlc.arg(observed_at)::timestamptz,clock_timestamp())
ON CONFLICT (computer_id) DO UPDATE
SET snapshot=EXCLUDED.snapshot,
    observed_at=EXCLUDED.observed_at,
    updated_at=EXCLUDED.updated_at;

-- name: DeleteLocalComputerKitUpdateSnapshot :exec
DELETE FROM local_computer_kit_update_snapshots
WHERE computer_id=sqlc.arg(computer_id)::text;

-- name: GetLocalComputerKitUpdateSnapshot :one
SELECT snapshot,observed_at
FROM local_computer_kit_update_snapshots
WHERE computer_id=sqlc.arg(computer_id)::text;

-- name: UpsertLocalComputerSpeechSnapshot :exec
INSERT INTO local_computer_speech_snapshots(computer_id,snapshot,observed_at,updated_at)
VALUES(sqlc.arg(computer_id)::text,sqlc.arg(snapshot)::jsonb,
       sqlc.arg(observed_at)::timestamptz,clock_timestamp())
ON CONFLICT (computer_id) DO UPDATE
SET snapshot=EXCLUDED.snapshot,
    observed_at=EXCLUDED.observed_at,
    updated_at=EXCLUDED.updated_at;

-- name: DeleteLocalComputerSpeechSnapshot :exec
DELETE FROM local_computer_speech_snapshots
WHERE computer_id=sqlc.arg(computer_id)::text;

-- name: GetLocalComputerSpeechSnapshot :one
SELECT snapshot
FROM local_computer_speech_snapshots
WHERE computer_id=sqlc.arg(computer_id)::text;

-- name: UpsertLocalComputerTtsSnapshot :exec
INSERT INTO local_computer_tts_snapshots(computer_id,snapshot,observed_at,updated_at)
VALUES(sqlc.arg(computer_id)::text,sqlc.arg(snapshot)::jsonb,
       sqlc.arg(observed_at)::timestamptz,clock_timestamp())
ON CONFLICT (computer_id) DO UPDATE
SET snapshot=EXCLUDED.snapshot,
    observed_at=EXCLUDED.observed_at,
    updated_at=EXCLUDED.updated_at;

-- name: DeleteLocalComputerTtsSnapshot :exec
DELETE FROM local_computer_tts_snapshots
WHERE computer_id=sqlc.arg(computer_id)::text;

-- name: GetLocalComputerTtsSnapshot :one
SELECT snapshot
FROM local_computer_tts_snapshots
WHERE computer_id=sqlc.arg(computer_id)::text;

-- name: ListLocalComputerTtsSnapshotsByComputerIDs :many
SELECT computer_id,snapshot
FROM local_computer_tts_snapshots
WHERE computer_id = ANY(sqlc.arg(computer_ids)::text[])
ORDER BY computer_id;

-- name: ListLocalModelUsersOnComputer :many
-- Active Agents on runtime pi placed on a Computer, limited to those the
-- viewer sees in the Tenant Agent directory (ListTenantAgentsForAccount).
SELECT registration.agent_management_id::text AS agent_id,
       agent.display_name,registration.runtime_model
FROM agent_registrations registration
JOIN actors agent
  ON agent.id=registration.actor_id AND agent.tenant_id=registration.tenant_id
WHERE registration.tenant_id=sqlc.arg(tenant_id)::text
  AND registration.computer_id=sqlc.arg(computer_id)::text
  AND registration.status='active'
  AND registration.local_runtime_type='pi'
  AND (
    registration.visibility_scope='workspace' OR
    COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)=sqlc.arg(viewer_actor_id)::text OR
    EXISTS (
      SELECT 1
      FROM active_room_members viewer_membership
      JOIN active_room_members agent_membership
        ON agent_membership.room_id=viewer_membership.room_id
       AND agent_membership.actor_id=registration.actor_id
      WHERE viewer_membership.actor_id=sqlc.arg(viewer_actor_id)::text
    )
  )
ORDER BY agent.display_name,registration.agent_management_id;

-- name: ListRoomAgentContextTelemetryBaseForAccount :many
-- Active Agent members of a Room or Side Chat visible to the signed-in Account,
-- paired with their active registration, placed Local Computer diagnostics,
-- local model snapshot, and current Meta Execution Context when materialized.
SELECT agent_actor.id AS agent_actor_id,
       agent_actor.display_name AS agent_display_name,
       coalesce(registration.local_runtime_type, '')::text AS runtime_type,
       coalesce(registration.runtime_model, '')::text AS runtime_model,
       computer.runtime_diagnostics,
       model_snapshot.snapshot AS local_model_snapshot,
       coalesce(context.context_key, '')::text AS context_key,
       (context.session IS NOT NULL)::boolean AS has_session,
       context.session_updated_at,
       context.compaction_state,
       context.updated_at AS context_updated_at,
       (coalesce(COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = caller.id, false)
         AND registration.agent_management_id IS NOT NULL
         AND room.archived_at IS NULL AND parent.archived_at IS NULL)::boolean AS can_manage_compaction
FROM rooms room
LEFT JOIN rooms parent
  ON parent.id = coalesce(room.parent_room_id, room.side_chat_of_room_id)
 AND parent.deleted_at IS NULL
JOIN actors caller
  ON caller.tenant_id = room.tenant_id
 AND caller.account_id = sqlc.arg(account_id)::text
 AND caller.kind = 'human'
JOIN active_room_members caller_member
  ON caller_member.room_id = collaboration_membership_room_id(room.id)
 AND caller_member.actor_id = caller.id
 AND room_actor_participating(room.id, caller.id)
JOIN active_room_members agent_member
  ON agent_member.room_id = collaboration_membership_room_id(room.id)
 AND agent_member.tenant_id = room.tenant_id
JOIN actors agent_actor
  ON agent_actor.id = agent_member.actor_id
 AND agent_actor.tenant_id = room.tenant_id
 AND agent_actor.kind = 'agent'
LEFT JOIN agent_registrations registration
  ON registration.actor_id = agent_actor.id
 AND registration.tenant_id = room.tenant_id
 AND registration.status = 'active'
LEFT JOIN runtime_local_computers computer
  ON computer.computer_id = registration.computer_id
 AND computer.status <> 'removed'
LEFT JOIN local_computer_model_snapshots model_snapshot
  ON model_snapshot.computer_id = computer.computer_id
LEFT JOIN agent_execution_contexts context
  ON context.tenant_id = room.tenant_id
 AND context.agent_actor_id = agent_actor.id
 AND context.context_kind = 'meta'
 AND context.room_id = collaboration_membership_room_id(room.id)
 AND context.membership_epoch_id = agent_member.membership_epoch_id
 AND context.terminal_reason IS NULL
WHERE room.id = sqlc.arg(room_id)::text
  AND room.deleted_at IS NULL
  AND room.deletion_started_at IS NULL
ORDER BY agent_member.joined_at, agent_actor.id;

-- name: ListAgentLocalRunUsagesByContextKeys :many
-- Persisted non-empty usage or estimated context breakdown payloads for the
-- given Execution Contexts, oldest first so callers can aggregate cumulative
-- session usage and take the latest turn.
SELECT run.context_key,
       run.run_id,
       run.status,
       run.usage,
       run.estimated_context_breakdown,
       run.created_at,
       run.finished_at,
       run.updated_at
FROM agent_local_runs run
WHERE run.context_key = ANY(sqlc.arg(context_keys)::text[])
  AND (
      (run.usage IS NOT NULL AND run.usage <> '{}'::jsonb)
      OR run.estimated_context_breakdown IS NOT NULL
  )
ORDER BY run.context_key, run.created_at, run.run_id;

-- name: ListMessagesRoutineModelOverrides :many
SELECT m.id AS message_id,
       coalesce(m.fired_routine_id, '')::text AS fired_routine_id,
       coalesce(rr.model_override, '')::text AS model_override,
       coalesce(rr.reasoning_effort_override, '')::text AS reasoning_effort_override,
       coalesce(rr.runs_in_mode, 'room')::text AS runs_in_mode,
       coalesce(
           run_snap.results_to_mode,
           CASE
               WHEN rr.results_to_mode IN ('room', 'thread', 'none') THEN rr.results_to_mode
               ELSE 'room'
           END,
           'room'
       )::text AS results_to_mode
FROM messages m
LEFT JOIN room_reminders rr
  ON rr.id = m.fired_routine_id
 AND rr.tenant_id = m.tenant_id
LEFT JOIN LATERAL (
  SELECT cand.results_to_mode
  FROM (
    SELECT rrun.results_to_mode, rrun.started_at, rrun.id
    FROM routine_runs rrun
    WHERE rrun.tenant_id = m.tenant_id
      AND rrun.message_id = m.id
      AND rrun.message_id IS NOT NULL
    UNION ALL
    SELECT rrun.results_to_mode, rrun.started_at, rrun.id
    FROM routine_run_messages rrm
    JOIN routine_runs rrun
      ON rrun.id = rrm.routine_run_id
     AND rrun.tenant_id = rrm.tenant_id
    WHERE rrm.tenant_id = m.tenant_id
      AND rrm.message_id = m.id
  ) cand
  ORDER BY cand.started_at DESC, cand.id DESC
  LIMIT 1
) run_snap ON true
WHERE m.tenant_id = sqlc.arg(tenant_id)::text
  AND m.id = ANY(sqlc.arg(message_ids)::text[]);

-- name: LinkRoutineRunsToLocalRun :exec
UPDATE routine_runs
SET run_session_id = sqlc.arg(run_session_id)::text,
    updated_at = clock_timestamp()
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND status = 'running'
  AND (
    message_id = ANY(sqlc.arg(message_ids)::text[])
    OR EXISTS (
      SELECT 1
      FROM routine_run_messages rrm
      WHERE rrm.routine_run_id = routine_runs.id
        AND rrm.tenant_id = routine_runs.tenant_id
        AND rrm.message_id = ANY(sqlc.arg(message_ids)::text[])
    )
  )
  AND (run_session_id IS NULL OR run_session_id = sqlc.arg(run_session_id)::text);

-- name: CompleteQuietRoutineRunsForLocalRun :many
-- Settles running routine_runs linked to a quiet succeeded Local Run where the
-- Agent intentionally posted no visible Room reply. External-delivery runs
-- (results_to_mode IN ('external_channel', 'linear_issue')) are excluded because
-- their terminal output is delivered externally rather than via a Room reply.
WITH target_runs AS (
    SELECT rr_run.id AS run_id,
           rr_run.routine_id,
           rr_run.tenant_id
    FROM routine_runs rr_run
    JOIN room_reminders rem
      ON rem.id = rr_run.routine_id
     AND rem.tenant_id = rr_run.tenant_id
    WHERE rr_run.tenant_id = sqlc.arg(tenant_id)::text
      AND rr_run.status = 'running'
      AND coalesce(rr_run.results_to_mode, '') NOT IN ('external_channel', 'linear_issue')
      AND (
          rem.quiet_when_unchanged = true
          OR rr_run.results_to_mode = 'none'
          OR (rr_run.results_to_mode IS NULL AND rem.results_to_mode = 'none')
      )
      AND (
        (sqlc.arg(run_session_id)::text <> '' AND rr_run.run_session_id = sqlc.arg(run_session_id)::text)
        OR (
          cardinality(sqlc.arg(message_ids)::text[]) > 0
          AND (
            rr_run.message_id = ANY(sqlc.arg(message_ids)::text[])
            OR EXISTS (
              SELECT 1
              FROM routine_run_messages rrm
              WHERE rrm.routine_run_id = rr_run.id
                AND rrm.tenant_id = rr_run.tenant_id
                AND rrm.message_id = ANY(sqlc.arg(message_ids)::text[])
            )
          )
        )
      )
),
settled_runs AS (
    UPDATE routine_runs rr_run
    SET status = 'skipped_quiet',
        finished_at = clock_timestamp(),
        summary = CASE
            WHEN sqlc.arg(summary)::text <> '' THEN sqlc.arg(summary)::text
            WHEN rr_run.summary <> '' THEN rr_run.summary
            ELSE 'quiet run: no changes or owner action needed'
        END,
        updated_at = clock_timestamp()
    FROM target_runs tr
    WHERE rr_run.id = tr.run_id
      AND rr_run.tenant_id = tr.tenant_id
      AND rr_run.status = 'running'
    RETURNING rr_run.id, rr_run.routine_id, rr_run.room_id, rr_run.tenant_id, rr_run.finished_at, rr_run.summary
),
updated_reminders AS (
    UPDATE room_reminders rem
    SET last_quiet_run_at = sr.finished_at,
        last_fire_status = CASE
            WHEN rem.last_fire_status IN ('rrule_completed', 'skipped_closed') THEN rem.last_fire_status
            ELSE 'skipped_quiet'
        END,
        last_fire_at = CASE
            WHEN rem.last_fire_status IN ('rrule_completed', 'skipped_closed') THEN rem.last_fire_at
            ELSE sr.finished_at
        END,
        last_fire_detail = CASE
            WHEN rem.last_fire_status IN ('rrule_completed', 'skipped_closed') THEN rem.last_fire_detail
            ELSE sr.summary
        END,
        updated_at = clock_timestamp()
    FROM settled_runs sr
    WHERE rem.id = sr.routine_id
      AND rem.tenant_id = sr.tenant_id
    RETURNING rem.id
)
SELECT sr.id, sr.routine_id, sr.room_id
FROM settled_runs sr
LEFT JOIN updated_reminders ur ON ur.id = sr.routine_id;

-- name: CompleteRoutineRunsForLocalRun :many
UPDATE routine_runs
SET status = sqlc.arg(status)::text,
    finished_at = clock_timestamp(),
    summary = CASE WHEN sqlc.arg(summary)::text <> '' THEN sqlc.arg(summary)::text ELSE summary END,
    error_message = CASE WHEN sqlc.arg(error_message)::text <> '' THEN sqlc.arg(error_message)::text ELSE error_message END,
    updated_at = clock_timestamp()
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND status = 'running'
  AND (
    run_session_id = sqlc.arg(run_session_id)::text
    OR (
      cardinality(sqlc.arg(message_ids)::text[]) > 0
      AND (
        message_id = ANY(sqlc.arg(message_ids)::text[])
        OR EXISTS (
          SELECT 1
          FROM routine_run_messages rrm
          WHERE rrm.routine_run_id = routine_runs.id
            AND rrm.tenant_id = routine_runs.tenant_id
            AND rrm.message_id = ANY(sqlc.arg(message_ids)::text[])
        )
      )
    )
  )
RETURNING id, routine_id, tenant_id, status;

-- name: ListRoutineRunsRequiringExternalDelivery :many
SELECT run.routine_id,
       run.id AS routine_run_id,
       coalesce(run.results_to_mode, '')::text AS results_to_mode,
       coalesce(run.results_to_target, '')::text AS results_to_target,
       coalesce(run.results_to_owner_actor_id, '')::text AS results_to_owner_actor_id
FROM routine_runs run
WHERE run.tenant_id = sqlc.arg(tenant_id)::text
  AND run.id = ANY(sqlc.arg(routine_run_ids)::text[])
  AND run.status = 'succeeded'
  AND run.results_to_mode IN ('external_channel', 'linear_issue')
  AND run.results_to_target IS NOT NULL
  AND run.results_to_owner_actor_id IS NOT NULL
  AND run.results_to_binding_snapshot IS NOT NULL;

-- name: ListSucceededExternalDeliveryRunsForLocalRun :many
SELECT run.routine_id,
       run.id AS routine_run_id,
       coalesce(run.results_to_mode, '')::text AS results_to_mode,
       coalesce(run.results_to_target, '')::text AS results_to_target,
       coalesce(run.results_to_owner_actor_id, '')::text AS results_to_owner_actor_id
FROM routine_runs run
WHERE run.tenant_id = sqlc.arg(tenant_id)::text
  AND run.status = 'succeeded'
  AND run.results_to_mode IN ('external_channel', 'linear_issue')
  AND run.results_to_target IS NOT NULL
  AND run.results_to_owner_actor_id IS NOT NULL
  AND run.results_to_binding_snapshot IS NOT NULL
  AND (
    run.run_session_id = sqlc.arg(run_session_id)::text
    OR (
      cardinality(sqlc.arg(message_ids)::text[]) > 0
      AND (
        run.message_id = ANY(sqlc.arg(message_ids)::text[])
        OR EXISTS (
          SELECT 1
          FROM routine_run_messages rrm
          WHERE rrm.routine_run_id = run.id
            AND rrm.tenant_id = run.tenant_id
            AND rrm.message_id = ANY(sqlc.arg(message_ids)::text[])
        )
      )
    )
  );

-- name: IsLocalRunServingExternalDeliveryRoutine :one
SELECT EXISTS (
    SELECT 1
    FROM routine_runs rr
    WHERE rr.tenant_id = sqlc.arg(tenant_id)::text
      AND rr.results_to_mode IN ('external_channel', 'linear_issue')
      AND (
        rr.run_session_id = sqlc.arg(run_id)::text
        OR EXISTS (
          SELECT 1
          FROM agent_local_run_inputs rel
          JOIN agent_runtime_inputs inp
            ON inp.context_key = rel.context_key
           AND inp.input_id = rel.input_id
          WHERE rel.run_id = sqlc.arg(run_id)::text
            AND (
              rr.message_id = inp.source_message_id
              OR (
                jsonb_typeof(inp.payload->'invocationMessageIds') = 'array'
                AND rr.message_id IS NOT NULL
                AND (inp.payload->'invocationMessageIds') ? rr.message_id
              )
              OR EXISTS (
                SELECT 1
                FROM routine_run_messages rrm
                WHERE rrm.routine_run_id = rr.id
                  AND rrm.tenant_id = rr.tenant_id
                  AND (
                    rrm.message_id = inp.source_message_id
                    OR (
                      jsonb_typeof(inp.payload->'invocationMessageIds') = 'array'
                      AND (inp.payload->'invocationMessageIds') ? rrm.message_id
                    )
                  )
              )
            )
        )
      )
)::boolean;

-- name: ListExternalDeliveryRoutineRunsForMessages :many
SELECT DISTINCT
       rr.id AS routine_run_id,
       msg_id.val::text AS message_id
FROM unnest(sqlc.arg(message_ids)::text[]) AS msg_id(val)
JOIN routine_runs rr
  ON rr.tenant_id = sqlc.arg(tenant_id)::text
 AND rr.results_to_mode IN ('external_channel', 'linear_issue')
 AND (
   rr.message_id = msg_id.val
   OR EXISTS (
     SELECT 1
     FROM routine_run_messages rrm
     WHERE rrm.routine_run_id = rr.id
       AND rrm.tenant_id = rr.tenant_id
       AND rrm.message_id = msg_id.val
   )
 );

-- name: ListLatestAgentRuntimeUsageUpdatedByRunIDs :many
-- Latest usage.updated presentation event payload per Run ID so context
-- telemetry surfaces can recover persisted Pi KV diagnostics across reloads.
SELECT DISTINCT ON (event.local_run_id)
       event.local_run_id,
       event.payload
FROM agent_runtime_status_events event
WHERE event.local_run_id = ANY(sqlc.arg(run_ids)::text[])
  AND event.event_type = 'usage.updated'
ORDER BY event.local_run_id, event.event_ordinal DESC;

-- name: GetLatestAgentRuntimeGoalStateEventForRun :one
-- Latest status.changed event payload carrying a goal_state object for one Run.
SELECT event.payload
FROM agent_runtime_status_events event
WHERE event.local_run_id = sqlc.arg(local_run_id)::text
  AND event.event_type = 'status.changed'
  AND event.payload ? 'goal_state'
ORDER BY event.event_ordinal DESC
LIMIT 1;

-- name: ListLatestAgentRuntimeGoalStateEventsByRunIDs :many
-- Latest status.changed event payload carrying goal_state per Run ID so Room
-- Run status reads hydrate Active Goal Bar state across reloads.
SELECT DISTINCT ON (event.local_run_id)
       event.local_run_id,
       event.payload
FROM agent_runtime_status_events event
WHERE event.local_run_id = ANY(sqlc.arg(run_ids)::text[])
  AND event.event_type = 'status.changed'
  AND event.payload ? 'goal_state'
ORDER BY event.local_run_id, event.event_ordinal DESC;

-- name: ListTenantUsageRunsForAccount :many
-- Tenant-scoped Agent Local Runs visible to the signed-in Account within a
-- lookback window, optionally filtered by Agent actor ID and/or Room ID.
SELECT run.run_id,
       context.agent_actor_id,
       agent_actor.display_name AS agent_display_name,
       coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '')::text AS effective_room_id,
       coalesce(registration.local_runtime_type, '')::text AS runtime_type,
       coalesce(registration.runtime_model, '')::text AS runtime_model,
       run.status,
       run.usage,
       run.terminal,
       run.created_at,
       run.started_at,
       run.finished_at,
       run.updated_at
FROM agent_local_runs run
JOIN agent_execution_contexts context
  ON context.context_key = run.context_key
JOIN actors caller
  ON caller.tenant_id = context.tenant_id
 AND caller.account_id = sqlc.arg(account_id)::text
 AND caller.kind = 'human'
JOIN actors agent_actor
  ON agent_actor.id = context.agent_actor_id
 AND agent_actor.tenant_id = context.tenant_id
LEFT JOIN agent_registrations registration
  ON registration.actor_id = context.agent_actor_id
 AND registration.tenant_id = context.tenant_id
 AND registration.status = 'active'
WHERE context.tenant_id = sqlc.arg(tenant_id)::text
  AND run.created_at >= sqlc.arg(since)::timestamptz
  AND (sqlc.arg(agent_actor_id)::text = '' OR context.agent_actor_id = sqlc.arg(agent_actor_id)::text)
  AND (
      sqlc.arg(room_id)::text = ''
      OR coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '') = sqlc.arg(room_id)::text
  )
  AND (
      registration.visibility_scope = 'workspace'
      OR COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = caller.id
      OR (
          coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '') <> ''
          AND EXISTS (
              SELECT 1
              FROM active_room_members caller_member
              WHERE caller_member.room_id = collaboration_membership_room_id(
                  coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''))
              )
                AND caller_member.actor_id = caller.id
          )
      )
  )
ORDER BY run.created_at DESC, run.run_id DESC
LIMIT 5000;

-- name: ListTenantUsageBucketsForAccount :many
-- Fast daily rollup query against agent_usage_buckets for 7d/30d/90d tenant
-- usage analytics with strict tenant and account visibility isolation.
SELECT bucket.bucket_day,
       bucket.agent_actor_id,
       coalesce(agent_actor.display_name, '')::text AS agent_display_name,
       bucket.room_id,
       bucket.workload_kind,
       bucket.provider,
       bucket.model,
       coalesce(registration.local_runtime_type, '')::text AS runtime_type,
       coalesce(registration.runtime_model, '')::text AS runtime_model,
       bucket.input_tokens,
       bucket.cache_read_tokens,
       bucket.cache_write_tokens,
       bucket.output_tokens,
       bucket.reasoning_tokens,
       bucket.local_tokens,
       bucket.cloud_tokens,
       bucket.run_count,
       bucket.succeeded_count,
       bucket.failed_count,
       bucket.canceled_count,
       bucket.compaction_count,
       bucket.estimated_cost_microusd
FROM agent_usage_buckets bucket
JOIN actors caller
  ON caller.tenant_id = bucket.tenant_id
 AND caller.account_id = sqlc.arg(account_id)::text
 AND caller.kind = 'human'
LEFT JOIN actors agent_actor
  ON agent_actor.id = bucket.agent_actor_id
 AND agent_actor.tenant_id = bucket.tenant_id
LEFT JOIN agent_registrations registration
  ON registration.actor_id = bucket.agent_actor_id
 AND registration.tenant_id = bucket.tenant_id
 AND registration.status = 'active'
WHERE bucket.tenant_id = sqlc.arg(tenant_id)::text
  AND bucket.bucket_day >= sqlc.arg(since_day)::date
  AND (sqlc.arg(agent_actor_id)::text = '' OR bucket.agent_actor_id = sqlc.arg(agent_actor_id)::text)
  AND (sqlc.arg(room_id)::text = '' OR bucket.room_id = sqlc.arg(room_id)::text)
  AND (
      (
          bucket.agent_actor_id = ''
          AND sqlc.arg(agent_actor_id)::text = ''
          AND sqlc.arg(room_id)::text = ''
      )
      OR registration.visibility_scope = 'workspace'
      OR COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = caller.id
      OR (
          bucket.room_id <> ''
          AND EXISTS (
              SELECT 1
              FROM active_room_members caller_member
              WHERE caller_member.room_id = collaboration_membership_room_id(bucket.room_id)
                AND caller_member.actor_id = caller.id
          )
      )
  )
ORDER BY bucket.bucket_day ASC, bucket.agent_actor_id, bucket.provider, bucket.model;

-- name: ListTenantUsageDailyBucketsFromRunsForAccount :many
-- SQL-aggregated daily rollup directly from agent_local_runs over a bounded
-- [since, until) UTC window with no 5000-row cap, used to backfill pre-bucket
-- 53-week heatmap days (before the earliest agent_usage_buckets day) and to
-- avoid truncating >5000-run histories on unbucketed tenants.
WITH scoped_runs AS (
    SELECT run.run_id,
           ((run.created_at AT TIME ZONE 'UTC')::date) AS bucket_day,
           context.agent_actor_id,
           coalesce(agent_actor.display_name, '')::text AS agent_display_name,
           coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '')::text AS room_id,
           CASE context.context_kind
               WHEN 'meta' THEN 'chat'
               WHEN 'alter_ego' THEN 'task'
               WHEN 'document' THEN 'document'
               ELSE 'run'
           END::text AS workload_kind,
           coalesce(NULLIF(btrim(registration.local_runtime_type), ''), 'unknown')::text AS runtime_type,
           coalesce(NULLIF(btrim(registration.runtime_model), ''), 'unknown')::text AS runtime_model,
           run.status,
           run.usage
    FROM agent_local_runs run
    JOIN agent_execution_contexts context
      ON context.context_key = run.context_key
    JOIN actors caller
      ON caller.tenant_id = context.tenant_id
     AND caller.account_id = sqlc.arg(account_id)::text
     AND caller.kind = 'human'
    JOIN actors agent_actor
      ON agent_actor.id = context.agent_actor_id
     AND agent_actor.tenant_id = context.tenant_id
    LEFT JOIN agent_registrations registration
      ON registration.actor_id = context.agent_actor_id
     AND registration.tenant_id = context.tenant_id
     AND registration.status = 'active'
    WHERE context.tenant_id = sqlc.arg(tenant_id)::text
      AND run.created_at >= sqlc.arg(since)::timestamptz
      AND run.created_at < sqlc.arg(until)::timestamptz
      AND (sqlc.arg(agent_actor_id)::text = '' OR context.agent_actor_id = sqlc.arg(agent_actor_id)::text)
      AND (
          sqlc.arg(room_id)::text = ''
          OR coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '') = sqlc.arg(room_id)::text
      )
      AND (
          registration.visibility_scope = 'workspace'
          OR COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = caller.id
          OR (
              coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '') <> ''
              AND EXISTS (
                  SELECT 1
                  FROM active_room_members caller_member
                  WHERE caller_member.room_id = collaboration_membership_room_id(
                      coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''))
                  )
                    AND caller_member.actor_id = caller.id
              )
          )
      )
),
expanded_usage AS (
    SELECT r.run_id,
           r.bucket_day,
           r.agent_actor_id,
           r.agent_display_name,
           r.room_id,
           r.workload_kind,
           r.status,
           left(coalesce(NULLIF(btrim(entry->>'provider'), ''), r.runtime_type, 'unknown'), 64)::text AS provider,
           left(coalesce(NULLIF(btrim(entry->>'model'), ''), r.runtime_model, 'unknown'), 128)::text AS model,
           r.runtime_type,
           r.runtime_model,
           greatest(0, coalesce((CASE WHEN (entry->>'input') ~ '^[0-9]+$' THEN (entry->>'input')::bigint END), 0))::bigint AS input_tokens,
           greatest(0, coalesce((CASE WHEN (entry->>'cache_read') ~ '^[0-9]+$' THEN (entry->>'cache_read')::bigint END), 0))::bigint AS cache_read_tokens,
           greatest(0, coalesce((CASE WHEN (entry->>'cache_write') ~ '^[0-9]+$' THEN (entry->>'cache_write')::bigint END), 0))::bigint AS cache_write_tokens,
           greatest(0, coalesce((CASE WHEN (entry->>'output') ~ '^[0-9]+$' THEN (entry->>'output')::bigint END), 0))::bigint AS output_tokens,
           greatest(0, coalesce((CASE WHEN (entry->>'reasoning') ~ '^[0-9]+$' THEN (entry->>'reasoning')::bigint END), 0))::bigint AS reasoning_tokens,
           greatest(0, coalesce((CASE WHEN (entry->>'compaction_count') ~ '^[0-9]+$' THEN (entry->>'compaction_count')::bigint END), 0))::bigint AS compaction_count,
           row_number() OVER (PARTITION BY r.run_id ORDER BY op.key, ord) AS entry_rank
    FROM scoped_runs r
    CROSS JOIN LATERAL jsonb_each(r.usage) AS op(key, value)
    CROSS JOIN LATERAL jsonb_array_elements(op.value) WITH ORDINALITY AS elem(entry, ord)
    WHERE r.usage IS NOT NULL
      AND jsonb_typeof(r.usage) = 'object'
      AND jsonb_typeof(op.value) = 'array'
      AND jsonb_typeof(entry) = 'object'
),
runs_without_usage AS (
    SELECT r.run_id,
           r.bucket_day,
           r.agent_actor_id,
           r.agent_display_name,
           r.room_id,
           r.workload_kind,
           r.status,
           left(CASE r.runtime_type
               WHEN 'codex' THEN 'openai'
               WHEN 'claude' THEN 'anthropic'
               ELSE r.runtime_type
           END, 64)::text AS provider,
           left(r.runtime_model, 128)::text AS model,
           r.runtime_type,
           r.runtime_model,
           0::bigint AS input_tokens,
           0::bigint AS cache_read_tokens,
           0::bigint AS cache_write_tokens,
           0::bigint AS output_tokens,
           0::bigint AS reasoning_tokens,
           0::bigint AS compaction_count,
           1::bigint AS entry_rank
    FROM scoped_runs r
    WHERE r.status IN ('succeeded', 'failed', 'canceled')
      AND NOT EXISTS (SELECT 1 FROM expanded_usage eu WHERE eu.run_id = r.run_id)
),
combined AS (
    SELECT * FROM expanded_usage
    UNION ALL
    SELECT * FROM runs_without_usage
),
classified_flags AS (
    SELECT *,
           (
               btrim(lower(model)) IN ('pi-default', 'localmodels/localmodels-agent')
               OR btrim(lower(model)) LIKE 'localmodels-lib-%'
               OR btrim(lower(model)) LIKE 'localmodels-library/%'
               OR btrim(lower(model)) LIKE 'local-llama/%'
               OR btrim(lower(model)) LIKE 'omlx/%'
               OR btrim(lower(model)) LIKE 'omlx-%'
               OR btrim(lower(model)) LIKE 'o-mlx/%'
               OR btrim(lower(model)) LIKE 'o-mlx-%'
               OR btrim(lower(model)) LIKE 'mlx/%'
               OR btrim(lower(model)) LIKE 'mlx-%'
               OR btrim(lower(model)) LIKE 'extgw-magpie/omlx/%'
               OR btrim(lower(model)) LIKE 'extgw-magpie/o-mlx/%'
               OR btrim(lower(model)) LIKE 'extgw-magpie/omlx-server/%'
               OR btrim(lower(model)) LIKE 'extgw-magpie/omlx-serve/%'
               OR btrim(lower(model)) LIKE 'extgw-magpie/mlx/%'
               OR btrim(lower(model)) LIKE 'extgw-magpie/mlx-lm/%'
               OR btrim(lower(model)) LIKE 'extgw-magpie/mlx-serve/%'
               OR btrim(lower(model)) LIKE 'extgw-magpie/ollama/%'
               OR btrim(lower(model)) LIKE 'extgw-magpie/lmstudio/%'
               OR btrim(lower(model)) LIKE 'extgw-magpie/lm-studio/%'
               OR btrim(lower(model)) LIKE 'extgw-magpie/local-llama/%'
               OR btrim(lower(model)) LIKE 'extgw-magpie/llama.cpp/%'
               OR btrim(lower(model)) LIKE 'extgw-magpie/llamacpp/%'
               OR (
                   (
                       btrim(lower(provider)) = 'pi'
                       OR (btrim(lower(runtime_type)) = 'pi' AND btrim(lower(provider)) = 'unknown')
                   )
                   AND (
                       btrim(lower(runtime_model)) IN ('pi-default', 'localmodels/localmodels-agent')
                       OR btrim(lower(runtime_model)) LIKE 'localmodels-lib-%'
                       OR btrim(lower(runtime_model)) LIKE 'localmodels-library/%'
                       OR btrim(lower(runtime_model)) LIKE 'local-llama/%'
                       OR btrim(lower(runtime_model)) LIKE 'omlx/%'
                       OR btrim(lower(runtime_model)) LIKE 'omlx-%'
                       OR btrim(lower(runtime_model)) LIKE 'o-mlx/%'
                       OR btrim(lower(runtime_model)) LIKE 'o-mlx-%'
                       OR btrim(lower(runtime_model)) LIKE 'mlx/%'
                       OR btrim(lower(runtime_model)) LIKE 'mlx-%'
                       OR btrim(lower(runtime_model)) LIKE 'extgw-magpie/omlx/%'
                       OR btrim(lower(runtime_model)) LIKE 'extgw-magpie/o-mlx/%'
                       OR btrim(lower(runtime_model)) LIKE 'extgw-magpie/omlx-server/%'
                       OR btrim(lower(runtime_model)) LIKE 'extgw-magpie/omlx-serve/%'
                       OR btrim(lower(runtime_model)) LIKE 'extgw-magpie/mlx/%'
                       OR btrim(lower(runtime_model)) LIKE 'extgw-magpie/mlx-lm/%'
                       OR btrim(lower(runtime_model)) LIKE 'extgw-magpie/mlx-serve/%'
                       OR btrim(lower(runtime_model)) LIKE 'extgw-magpie/ollama/%'
                       OR btrim(lower(runtime_model)) LIKE 'extgw-magpie/lmstudio/%'
                       OR btrim(lower(runtime_model)) LIKE 'extgw-magpie/lm-studio/%'
                       OR btrim(lower(runtime_model)) LIKE 'extgw-magpie/local-llama/%'
                       OR btrim(lower(runtime_model)) LIKE 'extgw-magpie/llama.cpp/%'
                       OR btrim(lower(runtime_model)) LIKE 'extgw-magpie/llamacpp/%'
                   )
               )
           ) AS is_local
    FROM combined
),
classified AS (
    SELECT bucket_day,
           agent_actor_id,
           agent_display_name,
           room_id,
           workload_kind,
           provider,
           model,
           runtime_type,
           runtime_model,
           input_tokens,
           cache_read_tokens,
           cache_write_tokens,
           output_tokens,
           reasoning_tokens,
           CASE
               WHEN is_local THEN (input_tokens + cache_read_tokens + cache_write_tokens + output_tokens)
               ELSE 0::bigint
           END AS local_tokens,
           CASE
               WHEN is_local THEN 0::bigint
               ELSE (input_tokens + cache_read_tokens + cache_write_tokens + output_tokens)
           END AS cloud_tokens,
           CASE WHEN entry_rank = 1 AND status IN ('succeeded', 'failed', 'canceled') THEN 1::bigint ELSE 0::bigint END AS run_count,
           CASE WHEN entry_rank = 1 AND status = 'succeeded' THEN 1::bigint ELSE 0::bigint END AS succeeded_count,
           CASE WHEN entry_rank = 1 AND status = 'failed' THEN 1::bigint ELSE 0::bigint END AS failed_count,
           CASE WHEN entry_rank = 1 AND status = 'canceled' THEN 1::bigint ELSE 0::bigint END AS canceled_count,
           compaction_count
    FROM classified_flags
)
SELECT bucket_day::date AS bucket_day,
       agent_actor_id,
       agent_display_name,
       room_id,
       workload_kind,
       provider,
       model,
       runtime_type,
       runtime_model,
       coalesce(sum(input_tokens), 0)::bigint AS input_tokens,
       coalesce(sum(cache_read_tokens), 0)::bigint AS cache_read_tokens,
       coalesce(sum(cache_write_tokens), 0)::bigint AS cache_write_tokens,
       coalesce(sum(output_tokens), 0)::bigint AS output_tokens,
       coalesce(sum(reasoning_tokens), 0)::bigint AS reasoning_tokens,
       coalesce(sum(local_tokens), 0)::bigint AS local_tokens,
       coalesce(sum(cloud_tokens), 0)::bigint AS cloud_tokens,
       coalesce(sum(run_count), 0)::bigint AS run_count,
       coalesce(sum(succeeded_count), 0)::bigint AS succeeded_count,
       coalesce(sum(failed_count), 0)::bigint AS failed_count,
       coalesce(sum(canceled_count), 0)::bigint AS canceled_count,
       coalesce(sum(compaction_count), 0)::bigint AS compaction_count,
       0::bigint AS estimated_cost_microusd
FROM classified
GROUP BY bucket_day, agent_actor_id, agent_display_name, room_id, workload_kind, provider, model, runtime_type, runtime_model
ORDER BY bucket_day ASC, agent_actor_id, provider, model;

-- name: ListTenantUsageRecentRunsForAccount :many
-- Latest 10 visible Agent Local Runs within the requested window for recent-run
-- sparklines and diagnostics without scanning full history.
SELECT run.run_id,
       context.agent_actor_id,
       agent_actor.display_name AS agent_display_name,
       coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '')::text AS effective_room_id,
       coalesce(registration.local_runtime_type, '')::text AS runtime_type,
       coalesce(registration.runtime_model, '')::text AS runtime_model,
       run.status,
       run.usage,
       run.terminal,
       run.created_at,
       run.started_at,
       run.finished_at,
       run.updated_at
FROM agent_local_runs run
JOIN agent_execution_contexts context
  ON context.context_key = run.context_key
JOIN actors caller
  ON caller.tenant_id = context.tenant_id
 AND caller.account_id = sqlc.arg(account_id)::text
 AND caller.kind = 'human'
JOIN actors agent_actor
  ON agent_actor.id = context.agent_actor_id
 AND agent_actor.tenant_id = context.tenant_id
LEFT JOIN agent_registrations registration
  ON registration.actor_id = context.agent_actor_id
 AND registration.tenant_id = context.tenant_id
 AND registration.status = 'active'
WHERE context.tenant_id = sqlc.arg(tenant_id)::text
  AND run.created_at >= sqlc.arg(since)::timestamptz
  AND (sqlc.arg(agent_actor_id)::text = '' OR context.agent_actor_id = sqlc.arg(agent_actor_id)::text)
  AND (
      sqlc.arg(room_id)::text = ''
      OR coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '') = sqlc.arg(room_id)::text
  )
  AND (
      registration.visibility_scope = 'workspace'
      OR COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = caller.id
      OR (
          coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '') <> ''
          AND EXISTS (
              SELECT 1
              FROM active_room_members caller_member
              WHERE caller_member.room_id = collaboration_membership_room_id(
                  coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''))
              )
                AND caller_member.actor_id = caller.id
          )
      )
  )
ORDER BY run.created_at DESC, run.run_id DESC
LIMIT 10;

-- name: ListTenantUsageFailureCodesForAccount :many
-- Aggregated failure-code counts over visible failed runs in the window.
SELECT coalesce(NULLIF(btrim(run.terminal->'failure'->>'code'), ''), 'unknown_error')::text AS failure_code,
       count(*)::bigint AS failure_count
FROM agent_local_runs run
JOIN agent_execution_contexts context
  ON context.context_key = run.context_key
JOIN actors caller
  ON caller.tenant_id = context.tenant_id
 AND caller.account_id = sqlc.arg(account_id)::text
 AND caller.kind = 'human'
LEFT JOIN agent_registrations registration
  ON registration.actor_id = context.agent_actor_id
 AND registration.tenant_id = context.tenant_id
 AND registration.status = 'active'
WHERE context.tenant_id = sqlc.arg(tenant_id)::text
  AND run.status = 'failed'
  AND run.created_at >= sqlc.arg(since)::timestamptz
  AND (sqlc.arg(agent_actor_id)::text = '' OR context.agent_actor_id = sqlc.arg(agent_actor_id)::text)
  AND (
      sqlc.arg(room_id)::text = ''
      OR coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '') = sqlc.arg(room_id)::text
  )
  AND (
      registration.visibility_scope = 'workspace'
      OR COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = caller.id
      OR (
          coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '') <> ''
          AND EXISTS (
              SELECT 1
              FROM active_room_members caller_member
              WHERE caller_member.room_id = collaboration_membership_room_id(
                  coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''))
              )
                AND caller_member.actor_id = caller.id
          )
      )
  )
GROUP BY 1
ORDER BY failure_count DESC, failure_code ASC;

-- name: ListTenantUsageAgentAvgDurationForAccount :many
-- Per-agent average duration in milliseconds across visible finished runs.
SELECT context.agent_actor_id,
       coalesce(
           round(
               avg(
                   greatest(
                       0,
                       extract(epoch FROM (run.finished_at - coalesce(run.started_at, run.created_at))) * 1000
                   )
               )
           )::bigint,
           0::bigint
       )::bigint AS avg_duration_ms
FROM agent_local_runs run
JOIN agent_execution_contexts context
  ON context.context_key = run.context_key
JOIN actors caller
  ON caller.tenant_id = context.tenant_id
 AND caller.account_id = sqlc.arg(account_id)::text
 AND caller.kind = 'human'
LEFT JOIN agent_registrations registration
  ON registration.actor_id = context.agent_actor_id
 AND registration.tenant_id = context.tenant_id
 AND registration.status = 'active'
WHERE context.tenant_id = sqlc.arg(tenant_id)::text
  AND run.finished_at IS NOT NULL
  AND run.created_at >= sqlc.arg(since)::timestamptz
  AND (sqlc.arg(agent_actor_id)::text = '' OR context.agent_actor_id = sqlc.arg(agent_actor_id)::text)
  AND (
      sqlc.arg(room_id)::text = ''
      OR coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '') = sqlc.arg(room_id)::text
  )
  AND (
      registration.visibility_scope = 'workspace'
      OR COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = caller.id
      OR (
          coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''), '') <> ''
          AND EXISTS (
              SELECT 1
              FROM active_room_members caller_member
              WHERE caller_member.room_id = collaboration_membership_room_id(
                  coalesce(NULLIF(run.status_room_id, ''), NULLIF(context.room_id, ''))
              )
                AND caller_member.actor_id = caller.id
          )
      )
  )
GROUP BY context.agent_actor_id;
