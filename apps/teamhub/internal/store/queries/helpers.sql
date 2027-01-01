-- Helper lifecycle, overview, knowledge sources, selective handoffs, and
-- conversation-to-helper intake queries.

-- name: ListAgentActiveRunBlockers :many
-- Split running and queued lookups so each branch uses its partial active-run
-- index instead of scanning historical terminal runs for every Context.
WITH agent_contexts AS MATERIALIZED (
    SELECT context_key,
           coalesce(room_id, '')::text AS room_id,
           coalesce(task_id, '')::text AS task_id
    FROM agent_execution_contexts
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND agent_actor_id = sqlc.arg(agent_actor_id)::text
)
SELECT run_id,
       context_key,
       room_id,
       task_id,
       status,
       created_at
FROM (
    SELECT run.run_id,
           run.context_key,
           context.room_id,
           context.task_id,
           run.status,
           run.created_at
    FROM agent_contexts context
    JOIN agent_local_runs run
      ON run.context_key = context.context_key
     AND run.status = 'running'
    UNION ALL
    SELECT run.run_id,
           run.context_key,
           context.room_id,
           context.task_id,
           run.status,
           run.created_at
    FROM agent_contexts context
    JOIN agent_local_runs run
      ON run.context_key = context.context_key
     AND run.status = 'queued'
) active_runs
ORDER BY created_at DESC, run_id DESC;

-- name: ListAgentSteeringInputBlockers :many
SELECT input.input_id,
       input.context_key,
       coalesce(context.room_id, '')::text AS room_id,
       coalesce(context.task_id, '')::text AS task_id,
       input.created_at
FROM agent_runtime_inputs input
JOIN agent_execution_contexts context
  ON context.context_key = input.context_key
WHERE context.tenant_id = sqlc.arg(tenant_id)::text
  AND context.agent_actor_id = sqlc.arg(agent_actor_id)::text
  AND input.status = 'steering'
ORDER BY input.created_at DESC, input.input_id DESC;

-- name: ListAgentPendingDecisionBlockers :many
SELECT decision.id,
       decision.room_id,
       coalesce(room.name, '')::text AS room_name,
       decision.message_id,
       decision.kind,
       coalesce(decision.view->>'title', decision.view->>'summary', decision.kind)::text AS title,
       coalesce((
         SELECT card.work_item_id
         FROM message_cards card
         WHERE card.message_id = decision.message_id
           AND card.tenant_id = decision.tenant_id
         LIMIT 1
       ), '')::text AS work_item_id,
       decision.created_at
FROM decisions decision
JOIN rooms room
  ON room.id = decision.room_id
 AND room.tenant_id = decision.tenant_id
 AND room.deleted_at IS NULL
WHERE decision.tenant_id = sqlc.arg(tenant_id)::text
  AND decision.status = 'pending'
  AND (
    decision.requested_by_actor_id = sqlc.arg(agent_actor_id)::text
    OR decision.decider_actor_id = sqlc.arg(agent_actor_id)::text
    OR room.direct_agent_actor_id = sqlc.arg(agent_actor_id)::text
  )
ORDER BY decision.created_at DESC, decision.id DESC;

-- name: ListAgentOpenWorkItemBlockers :many
SELECT item.id,
       item.number,
       item.kind,
       item.title,
       item.state,
       item.priority,
       coalesce(item.task_execution_status, '')::text AS task_execution_status,
       coalesce((
         SELECT link.room_id
         FROM work_item_room_links link
         WHERE link.work_item_id = item.id
           AND link.tenant_id = item.tenant_id
           AND link.link_type = 'origin'
         ORDER BY link.created_at ASC
         LIMIT 1
       ), '')::text AS origin_room_id,
       coalesce((
         SELECT link.room_id
         FROM work_item_room_links link
         WHERE link.work_item_id = item.id
           AND link.tenant_id = item.tenant_id
           AND link.link_type = 'work'
         ORDER BY link.created_at ASC
         LIMIT 1
       ), '')::text AS work_room_id,
       item.version,
       item.updated_at
FROM work_items item
JOIN work_item_assignments assignment
  ON assignment.work_item_id = item.id
 AND assignment.tenant_id = item.tenant_id
WHERE item.tenant_id = sqlc.arg(tenant_id)::text
  AND assignment.actor_id = sqlc.arg(agent_actor_id)::text
  AND item.archived_at IS NULL
  AND item.state <> 'resolved'
ORDER BY item.updated_at DESC, item.id DESC;

-- name: ListAgentOwnedEnabledRoutinesForArchive :many
SELECT reminder.id,
       reminder.room_id,
       coalesce(room.name, '')::text AS room_name,
       reminder.name,
       coalesce(reminder.cadence_kind, '')::text AS cadence_kind,
       reminder.enabled,
       (reminder."trigger" IS NOT NULL)::boolean AS is_listener,
       reminder.next_run_at
FROM room_reminders reminder
JOIN rooms room
  ON room.id = reminder.room_id
 AND room.tenant_id = reminder.tenant_id
 AND room.deleted_at IS NULL
WHERE reminder.tenant_id = sqlc.arg(tenant_id)::text
  AND reminder.enabled = true
  AND (
    reminder.template_agent_actor_id = sqlc.arg(agent_actor_id)::text
    OR room.direct_agent_actor_id = sqlc.arg(agent_actor_id)::text
  )
ORDER BY reminder.created_at DESC, reminder.id DESC;

-- name: ListAgentSharedRoomsForArchive :many
SELECT room.id AS room_id,
       room.name AS room_name,
       (
         SELECT count(*)::bigint
         FROM active_room_members member
         WHERE member.room_id = room.id
           AND member.tenant_id = room.tenant_id
       ) AS member_count,
       (
         SELECT count(*)::bigint
         FROM room_reminders r
         WHERE r.room_id = room.id
           AND r.tenant_id = room.tenant_id
           AND r.enabled = true
           AND r.mention_actor_id = sqlc.arg(agent_actor_id)::text
       ) AS enabled_mention_routine_count
FROM active_room_members membership
JOIN rooms room
  ON room.id = membership.room_id
 AND room.tenant_id = membership.tenant_id
 AND room.deleted_at IS NULL
WHERE membership.tenant_id = sqlc.arg(tenant_id)::text
  AND membership.actor_id = sqlc.arg(agent_actor_id)::text
  AND room.direct_agent_actor_id IS NULL
  AND room.channel_agent_actor_id IS NULL
  AND room.side_chat_of_room_id IS NULL
  AND room.parent_room_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM work_item_room_links link
    WHERE link.room_id = room.id
      AND link.tenant_id = room.tenant_id
      AND link.link_type = 'work'
  )
ORDER BY room.updated_at DESC, room.id DESC;

-- name: ArchiveAgentRegistration :execrows
UPDATE agent_registrations
SET status = 'archived',
    archived_at = clock_timestamp(),
    archived_by_actor_id = sqlc.arg(archived_by_actor_id)::text,
    configuration_revision = configuration_revision + 1,
    updated_at = clock_timestamp()
WHERE actor_id = sqlc.arg(actor_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND status = 'active'
  AND agent_type <> 'anotherme'
  AND (
    sqlc.narg(expected_revision)::bigint IS NULL
    OR configuration_revision = sqlc.narg(expected_revision)::bigint
  );

-- name: RestoreAgentRegistration :execrows
UPDATE agent_registrations
SET status = 'active',
    archived_at = NULL,
    archived_by_actor_id = NULL,
    configuration_revision = configuration_revision + 1,
    updated_at = clock_timestamp()
WHERE actor_id = sqlc.arg(actor_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND status = 'archived'
  AND (
    sqlc.narg(expected_revision)::bigint IS NULL
    OR configuration_revision = sqlc.narg(expected_revision)::bigint
  );

-- name: PauseAgentDirectAndTemplateRoutines :many
UPDATE room_reminders
SET enabled = false,
    next_run_at = NULL,
    revision = revision + 1,
    updated_at = clock_timestamp()
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND enabled = true
  AND (
    template_agent_actor_id = sqlc.arg(agent_actor_id)::text
    OR room_id IN (
      SELECT id FROM rooms
      WHERE tenant_id = sqlc.arg(tenant_id)::text
        AND direct_agent_actor_id = sqlc.arg(agent_actor_id)::text
        AND deleted_at IS NULL
    )
  )
RETURNING *;

-- name: PauseAgentDirectRoomRoutines :many
UPDATE room_reminders
SET enabled = false,
    next_run_at = NULL,
    revision = revision + 1,
    updated_at = clock_timestamp()
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND enabled = true
  AND room_id IN (
    SELECT id FROM rooms
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND direct_agent_actor_id = sqlc.arg(agent_actor_id)::text
      AND deleted_at IS NULL
  )
RETURNING *;

-- name: ListEnabledRoutinesTargetingAgentForRestore :many
-- Locks still-enabled Routines referencing the restored Agent so past-due
-- schedules advance without backfilling missed runs.
SELECT reminder.*
FROM room_reminders reminder
JOIN rooms room
  ON room.id = reminder.room_id
 AND room.tenant_id = reminder.tenant_id
 AND room.deleted_at IS NULL
WHERE reminder.tenant_id = sqlc.arg(tenant_id)::text
  AND reminder.enabled = true
  AND reminder.next_run_at IS NOT NULL
  AND reminder.next_run_at < clock_timestamp()
  AND (
    room.direct_agent_actor_id = sqlc.arg(agent_actor_id)::text
    OR reminder.template_agent_actor_id = sqlc.arg(agent_actor_id)::text
    OR reminder.mention_actor_id = sqlc.arg(agent_actor_id)::text
  )
ORDER BY reminder.id
FOR UPDATE OF reminder;

-- name: SuspendOpenAgentExecutionContextsForArchive :many
-- Suspends open Contexts for a reversible archive without setting
-- terminal_reason so history and Context continuity survive restore.
UPDATE agent_execution_contexts
SET target_residency = 'suspended',
    state_revision = state_revision + 1,
    updated_at = clock_timestamp()
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
  AND terminal_reason IS NULL
RETURNING context_key;

-- name: SettleAgentContextInputsForAgentArchive :execrows
UPDATE agent_runtime_inputs
SET status = 'handled',
    selection_result = jsonb_build_object(
        'selected', 'discard',
        'reason', 'agent_archived'
    ),
    steer_outcome = 'uncertain',
    updated_at = clock_timestamp()
WHERE context_key = sqlc.arg(context_key)::text
  AND status = 'steering';

-- name: UnassignAgentOpenWorkItemsForArchive :many
DELETE FROM work_item_assignments assignment
USING work_items item
WHERE assignment.work_item_id = item.id
  AND assignment.tenant_id = item.tenant_id
  AND assignment.tenant_id = sqlc.arg(tenant_id)::text
  AND assignment.actor_id = sqlc.arg(agent_actor_id)::text
  AND item.archived_at IS NULL
  AND item.state <> 'resolved'
RETURNING assignment.work_item_id;

-- name: ListHelperGoals :many
SELECT item.id,
       item.number,
       item.kind,
       item.title,
       item.description,
       item.state,
       coalesce(item.resolution, '')::text AS resolution,
       coalesce(item.wait_reason, '')::text AS wait_reason,
       item.priority,
       coalesce(item.task_execution_status, '')::text AS task_execution_status,
       item.version,
       coalesce(item.parent_work_item_id, '')::text AS parent_work_item_id,
       item.deliverables_json,
       coalesce((
         SELECT link.room_id
         FROM work_item_room_links link
         WHERE link.work_item_id = item.id
           AND link.tenant_id = item.tenant_id
           AND link.link_type = 'origin'
         ORDER BY link.created_at ASC
         LIMIT 1
       ), '')::text AS origin_room_id,
       coalesce((
         SELECT link.room_id
         FROM work_item_room_links link
         WHERE link.work_item_id = item.id
           AND link.tenant_id = item.tenant_id
           AND link.link_type = 'work'
         ORDER BY link.created_at ASC
         LIMIT 1
       ), '')::text AS work_room_id,
       (
         SELECT count(*)::bigint
         FROM message_cards card
         JOIN decisions dec
           ON dec.message_id = card.message_id
          AND dec.tenant_id = card.tenant_id
         WHERE card.tenant_id = item.tenant_id
           AND card.work_item_id = item.id
           AND dec.status = 'pending'
       ) AS pending_decision_count,
       (
         SELECT count(*)::bigint
         FROM work_items child
         WHERE child.tenant_id = item.tenant_id
           AND child.parent_work_item_id = item.id
           AND child.archived_at IS NULL
           AND child.state <> 'resolved'
       ) AS unresolved_child_count,
       item.created_at,
       item.updated_at
FROM work_items item
JOIN work_item_assignments assignment
  ON assignment.work_item_id = item.id
 AND assignment.tenant_id = item.tenant_id
WHERE item.tenant_id = sqlc.arg(tenant_id)::text
  AND assignment.actor_id = sqlc.arg(agent_actor_id)::text
  AND item.archived_at IS NULL
ORDER BY (item.state = 'resolved') ASC, item.updated_at DESC, item.id DESC
LIMIT sqlc.arg(row_limit)::int;

-- name: ListHelperDirectAndTemplateRoutines :many
SELECT reminder.*
FROM room_reminders reminder
JOIN rooms room
  ON room.id = reminder.room_id
 AND room.tenant_id = reminder.tenant_id
 AND room.deleted_at IS NULL
WHERE reminder.tenant_id = sqlc.arg(tenant_id)::text
  AND (
    room.direct_agent_actor_id = sqlc.arg(agent_actor_id)::text
    OR reminder.template_agent_actor_id = sqlc.arg(agent_actor_id)::text
  )
ORDER BY reminder.enabled DESC, reminder.updated_at DESC, reminder.id DESC
LIMIT sqlc.arg(row_limit)::int;

-- name: CountAgentPausedDirectAndTemplateRoutines :one
SELECT count(*)::bigint
FROM room_reminders reminder
JOIN rooms room
  ON room.id = reminder.room_id
 AND room.tenant_id = reminder.tenant_id
 AND room.deleted_at IS NULL
WHERE reminder.tenant_id = sqlc.arg(tenant_id)::text
  AND reminder.enabled = false
  AND (
    room.direct_agent_actor_id = sqlc.arg(agent_actor_id)::text
    OR reminder.template_agent_actor_id = sqlc.arg(agent_actor_id)::text
  );

-- name: GetHelperWorkItemByIDForAgent :one
SELECT item.id,
       item.number,
       item.kind,
       item.title,
       item.description,
       item.state,
       coalesce(item.resolution, '')::text AS resolution,
       item.deliverables_json,
       item.version,
       item.updated_at
FROM work_items item
JOIN work_item_assignments assignment
  ON assignment.work_item_id = item.id
 AND assignment.tenant_id = item.tenant_id
WHERE item.id = sqlc.arg(work_item_id)::text
  AND item.tenant_id = sqlc.arg(tenant_id)::text
  AND assignment.actor_id = sqlc.arg(agent_actor_id)::text
  AND item.archived_at IS NULL;

-- name: ListHelperCandidateTargetsByPurpose :many
SELECT registration.actor_id,
       agent.display_name,
       registration.description,
       registration.helper_purpose,
       registration.helper_rule,
       coalesce(registration.avatar_key, '')::text AS avatar_key,
       coalesce(direct_room.id, '')::text AS direct_room_id
FROM agent_registrations registration
JOIN actors agent
  ON agent.id = registration.actor_id
 AND agent.tenant_id = registration.tenant_id
LEFT JOIN rooms direct_room
  ON direct_room.tenant_id = registration.tenant_id
 AND direct_room.direct_human_actor_id = sqlc.arg(sponsor_actor_id)::text
 AND direct_room.direct_agent_actor_id = registration.actor_id
 AND direct_room.deletion_started_at IS NULL
 AND direct_room.deleted_at IS NULL
WHERE registration.tenant_id = sqlc.arg(tenant_id)::text
  AND COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = sqlc.arg(sponsor_actor_id)::text
  AND registration.status = 'active'
  AND registration.agent_type = 'general'
  AND registration.actor_id <> sqlc.arg(exclude_actor_id)::text
  AND (
    sqlc.arg(helper_purpose)::text = ''
    OR registration.helper_purpose = sqlc.arg(helper_purpose)::text
  )
ORDER BY registration.updated_at DESC, registration.actor_id ASC
LIMIT sqlc.arg(row_limit)::int;

-- name: ListAgentKnowledgeSources :many
SELECT id,
       tenant_id,
       agent_actor_id,
       source_kind,
       title,
       content,
       document_id,
       wiki_page_key,
       provenance_label,
       source_handoff_id,
       source_agent_actor_id,
       source_work_item_id,
       created_by_actor_id,
       created_at,
       updated_at,
       local_computer_id,
       local_vault_id,
       local_vault_meta
FROM agent_knowledge_sources
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
ORDER BY (source_kind = 'note' AND provenance_label = 'background-context-card.md') DESC,
         created_at DESC, id DESC
LIMIT sqlc.arg(row_limit)::int;

-- name: ListAgentKnowledgeSourceTitlesByAgents :many
SELECT ranked.agent_actor_id, ranked.title
FROM (
    SELECT agent_actor_id,
           title,
           ROW_NUMBER() OVER (
               PARTITION BY agent_actor_id
               ORDER BY (source_kind = 'note' AND provenance_label = 'background-context-card.md') DESC,
                        created_at DESC,
                        id DESC
           ) AS rn
    FROM agent_knowledge_sources
    WHERE tenant_id = sqlc.arg(tenant_id)::text
      AND agent_actor_id = ANY(sqlc.arg(agent_actor_ids)::text[])
) ranked
WHERE ranked.rn <= sqlc.arg(per_agent_limit)::int
ORDER BY ranked.agent_actor_id, ranked.rn;

-- name: GetAgentKnowledgeSource :one
SELECT id,
       tenant_id,
       agent_actor_id,
       source_kind,
       title,
       content,
       document_id,
       wiki_page_key,
       provenance_label,
       source_handoff_id,
       source_agent_actor_id,
       source_work_item_id,
       created_by_actor_id,
       created_at,
       updated_at,
       local_computer_id,
       local_vault_id,
       local_vault_meta
FROM agent_knowledge_sources
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text;

-- name: CreateAgentKnowledgeSource :one
INSERT INTO agent_knowledge_sources (
    id, tenant_id, agent_actor_id, source_kind, title, content,
    document_id, wiki_page_key, local_computer_id, local_vault_id, local_vault_meta,
    provenance_label, source_handoff_id, source_agent_actor_id, source_work_item_id,
    created_by_actor_id
) VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(agent_actor_id)::text,
    sqlc.arg(source_kind)::text,
    sqlc.arg(title)::text,
    sqlc.arg(content)::text,
    sqlc.narg(document_id)::text,
    sqlc.narg(wiki_page_key)::text,
    sqlc.narg(local_computer_id)::text,
    sqlc.narg(local_vault_id)::text,
    coalesce(sqlc.narg(local_vault_meta)::jsonb, '{}'::jsonb),
    sqlc.arg(provenance_label)::text,
    sqlc.narg(source_handoff_id)::text,
    sqlc.narg(source_agent_actor_id)::text,
    sqlc.narg(source_work_item_id)::text,
    sqlc.arg(created_by_actor_id)::text
)
RETURNING *;

-- name: GetSponsorLocalComputerForHelperKnowledge :one
SELECT computer_id,
       display_name
FROM local_computers
WHERE computer_id = sqlc.arg(computer_id)::text
  AND owner_tenant_id = sqlc.arg(tenant_id)::text
  AND owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND removed_at IS NULL
  AND status <> 'removed';

-- name: DeleteAgentKnowledgeSource :execrows
DELETE FROM agent_knowledge_sources
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text;

-- name: GetAuthorizedDocumentForHelperKnowledge :one
SELECT document.id,
       document.title
FROM documents document
JOIN actors caller
  ON caller.tenant_id = document.tenant_id
 AND caller.account_id = sqlc.arg(account_id)::text
 AND caller.kind = 'human'
WHERE document.id = sqlc.arg(document_id)::text
  AND document.tenant_id = sqlc.arg(tenant_id)::text
  AND document.status = 'active'
  AND EXISTS (
    SELECT 1 FROM resolve_human_document_access_v2(sqlc.arg(account_id)::text, document.id) access
    WHERE access.tenant_id = document.tenant_id
      AND access.can_read = true
  )
  AND NOT EXISTS (
    SELECT 1
    FROM document_context_bindings binding
    JOIN personal_wikis wiki
      ON wiki.id = binding.wiki_id
     AND wiki.tenant_id = binding.tenant_id
    WHERE binding.document_id = document.id
      AND binding.tenant_id = document.tenant_id
      AND binding.binding_kind = 'wiki_page'
      AND wiki.owner_actor_id <> caller.id
  );

-- name: GetSponsorWikiPageForHelperKnowledge :one
SELECT page.page_key,
       doc.title
FROM personal_wikis wiki
JOIN document_wiki_pages page
  ON page.wiki_id = wiki.id
 AND page.tenant_id = wiki.tenant_id
JOIN documents doc
  ON doc.id = page.document_id
 AND doc.tenant_id = page.tenant_id
 AND doc.status = 'active'
WHERE wiki.tenant_id = sqlc.arg(tenant_id)::text
  AND wiki.owner_actor_id = sqlc.arg(owner_actor_id)::text
  AND wiki.deleted_at IS NULL
  AND page.page_key = lower(btrim(sqlc.arg(page_key)::text))
LIMIT 1;

-- name: GetAgentMemorySummaryForHandoff :one
SELECT revision,
       coalesce(document->>'summary', '')::text AS summary,
       coalesce(document->>'memory', '')::text AS memory
FROM agent_memories
WHERE agent_id = sqlc.arg(agent_management_id)::text;

-- name: GetHelperHandoffByIdempotencyKey :one
SELECT id,
       tenant_id,
       source_agent_actor_id,
       source_work_item_id,
       target_agent_actor_id,
       initiated_by_actor_id,
       mode,
       confirmed_payload_sha256,
       items_json,
       created_knowledge_source_ids,
       idempotency_key,
       created_at
FROM helper_handoffs
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND initiated_by_actor_id = sqlc.arg(initiated_by_actor_id)::text
  AND idempotency_key = sqlc.arg(idempotency_key)::text;

-- name: CreateHelperHandoff :one
INSERT INTO helper_handoffs (
    id, tenant_id, source_agent_actor_id, source_work_item_id,
    target_agent_actor_id, initiated_by_actor_id, mode,
    confirmed_payload_sha256, items_json, created_knowledge_source_ids,
    idempotency_key
) VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(source_agent_actor_id)::text,
    sqlc.narg(source_work_item_id)::text,
    sqlc.arg(target_agent_actor_id)::text,
    sqlc.arg(initiated_by_actor_id)::text,
    sqlc.arg(mode)::text,
    sqlc.arg(confirmed_payload_sha256)::text,
    sqlc.arg(items_json)::jsonb,
    sqlc.arg(created_knowledge_source_ids)::text[],
    sqlc.arg(idempotency_key)::text
)
RETURNING *;

-- name: ListHelperHandoffsForAgent :many
SELECT id,
       tenant_id,
       source_agent_actor_id,
       source_work_item_id,
       target_agent_actor_id,
       initiated_by_actor_id,
       mode,
       confirmed_payload_sha256,
       items_json,
       created_knowledge_source_ids,
       idempotency_key,
       created_at
FROM helper_handoffs
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND (
    source_agent_actor_id = sqlc.arg(agent_actor_id)::text
    OR target_agent_actor_id = sqlc.arg(agent_actor_id)::text
  )
  AND (
    sqlc.narg(cursor_created_at)::timestamptz IS NULL
    OR (created_at, id) < (sqlc.narg(cursor_created_at)::timestamptz, sqlc.arg(cursor_id)::text)
  )
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg(row_limit)::int;

-- name: ListSponsorActiveHelpersForIntake :many
SELECT registration.actor_id,
       agent.display_name,
       registration.description,
       registration.helper_purpose,
       registration.helper_rule,
       coalesce(registration.avatar_key, '')::text AS avatar_key,
       coalesce(direct_room.id, '')::text AS direct_room_id,
       registration.updated_at
FROM agent_registrations registration
JOIN actors agent
  ON agent.id = registration.actor_id
 AND agent.tenant_id = registration.tenant_id
LEFT JOIN rooms direct_room
  ON direct_room.tenant_id = registration.tenant_id
 AND direct_room.direct_human_actor_id = sqlc.arg(sponsor_actor_id)::text
 AND direct_room.direct_agent_actor_id = registration.actor_id
 AND direct_room.deletion_started_at IS NULL
 AND direct_room.deleted_at IS NULL
WHERE registration.tenant_id = sqlc.arg(tenant_id)::text
  AND COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = sqlc.arg(sponsor_actor_id)::text
  AND registration.status = 'active'
  AND registration.agent_type = 'general'
ORDER BY registration.updated_at DESC, registration.actor_id ASC
LIMIT 100;

-- name: ListAuthorizedRoomMessagesByIDs :many
SELECT message.id,
       message.body,
       message.author_actor_id,
       author.display_name AS author_display_name,
       author.kind AS author_kind,
       coalesce(message.room_seq, 0)::bigint AS room_seq,
       message.created_at
FROM messages message
JOIN rooms room
  ON room.id = message.room_id
 AND room.tenant_id = message.tenant_id
 AND room.deleted_at IS NULL
JOIN rooms access_room
  ON access_room.id = COALESCE(room.parent_room_id, room.id)
 AND access_room.tenant_id = room.tenant_id
 AND access_room.deleted_at IS NULL
JOIN actors caller
  ON caller.tenant_id = room.tenant_id
 AND caller.account_id = sqlc.arg(account_id)::text
 AND caller.kind = 'human'
JOIN active_room_members membership
  ON membership.room_id = access_room.id
 AND membership.tenant_id = access_room.tenant_id
 AND membership.actor_id = caller.id
LEFT JOIN room_member_states participation
  ON participation.room_id = access_room.id
 AND participation.actor_id = caller.id
 AND participation.participation_epoch_id = membership.membership_epoch_id
JOIN actors author
  ON author.id = message.author_actor_id
 AND author.tenant_id = message.tenant_id
WHERE message.tenant_id = sqlc.arg(tenant_id)::text
  AND message.room_id = sqlc.arg(room_id)::text
  AND message.id = ANY(sqlc.arg(message_ids)::text[])
  AND message.message_kind = 'conversation'
  AND message.room_seq IS NOT NULL
  AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = caller.id)
  AND (participation.left_at IS NULL OR message.room_seq <= participation.left_room_seq)
  AND NOT EXISTS (
    SELECT 1 FROM agent_runtime_inputs withdrawn
    WHERE withdrawn.source_kind='inbox' AND withdrawn.source_message_id=message.id
      AND withdrawn.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb
      AND NOT EXISTS (SELECT 1 FROM agent_runtime_inputs remaining WHERE remaining.source_kind='inbox' AND remaining.source_message_id=withdrawn.source_message_id AND (remaining.selection_result @> '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb) IS NOT TRUE)
  )
ORDER BY message.room_seq ASC, message.id ASC;

-- name: GetSponsorAnotherMePlacement :one
SELECT computer_id,
       local_runtime_type,
       workspace_grant_id,
       runtime_model,
       runtime_reasoning_effort
FROM agent_registrations
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND COALESCE(user_artifact_owner_actor_id, represented_human_actor_id, created_by_actor_id) = sqlc.arg(sponsor_actor_id)::text
  AND agent_type = 'anotherme'
  AND status = 'active'
LIMIT 1;
