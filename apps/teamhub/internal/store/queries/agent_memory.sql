-- Queries for editable Agent working memory history (90-day retention) and
-- deterministic zero-LLM monthly work journals.

-- name: InsertAgentMemoryRevision :one
INSERT INTO agent_memory_revisions (
    id,
    agent_id,
    revision,
    source,
    actor_id,
    note,
    before_summary,
    after_summary,
    before_memory,
    after_memory,
    restored_from_revision_id
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(agent_id)::text,
    sqlc.arg(revision)::bigint,
    sqlc.arg(source)::text,
    sqlc.narg(actor_id)::text,
    sqlc.arg(note)::text,
    sqlc.arg(before_summary)::text,
    sqlc.arg(after_summary)::text,
    sqlc.arg(before_memory)::text,
    sqlc.arg(after_memory)::text,
    sqlc.narg(restored_from_revision_id)::text
)
RETURNING *;

-- name: ListAgentMemoryRevisions :many
SELECT *
FROM agent_memory_revisions
WHERE agent_id = sqlc.arg(agent_id)::text
  AND created_at >= clock_timestamp() - interval '90 days'
  AND (
      NOT sqlc.arg(has_cursor)::boolean
      OR (created_at, id) < (sqlc.arg(cursor_created_at)::timestamptz, sqlc.arg(cursor_id)::text)
  )
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg(page_limit)::int;

-- name: GetAgentMemoryRevision :one
SELECT *
FROM agent_memory_revisions
WHERE id = sqlc.arg(id)::text
  AND agent_id = sqlc.arg(agent_id)::text
  AND created_at >= clock_timestamp() - interval '90 days';

-- name: ListAgentMemoryRevisionsAfter :many
SELECT *
FROM agent_memory_revisions
WHERE agent_id = sqlc.arg(agent_id)::text
  AND revision > sqlc.arg(after_revision)::bigint
ORDER BY revision ASC, created_at ASC, id ASC
LIMIT 500;

-- name: DeleteExpiredAgentMemoryRevisionsForAgent :execrows
DELETE FROM agent_memory_revisions
WHERE agent_id = sqlc.arg(agent_id)::text
  AND created_at < clock_timestamp() - interval '90 days';

-- name: InsertAgentMemoryJournalEntry :execrows
INSERT INTO agent_memory_journal_entries (
    id,
    agent_id,
    work_item_id,
    month_key,
    entry_line,
    entry_source,
    occurred_at
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(agent_id)::text,
    sqlc.arg(work_item_id)::text,
    sqlc.arg(month_key)::text,
    sqlc.arg(entry_line)::text,
    'work_item',
    sqlc.arg(occurred_at)::timestamptz
)
ON CONFLICT (agent_id, work_item_id) DO NOTHING;

-- name: InsertAgentMemorySalvageJournalEntry :execrows
INSERT INTO agent_memory_journal_entries (
    id,
    agent_id,
    work_item_id,
    month_key,
    entry_line,
    entry_source,
    entry_fingerprint,
    occurred_at
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(agent_id)::text,
    NULL,
    sqlc.arg(month_key)::text,
    sqlc.arg(entry_line)::text,
    'memory_salvage',
    sqlc.arg(entry_fingerprint)::text,
    sqlc.arg(occurred_at)::timestamptz
)
ON CONFLICT (agent_id, month_key, entry_fingerprint) WHERE entry_fingerprint IS NOT NULL DO NOTHING;

-- name: ListAgentMemoryJournalEntries :many
SELECT *
FROM agent_memory_journal_entries
WHERE agent_id = sqlc.arg(agent_id)::text
ORDER BY month_key DESC, occurred_at ASC, id ASC
LIMIT 1000;

-- name: UpsertAgentMemoryRetiredEntry :exec
INSERT INTO agent_memory_retired_entries (
    id,
    agent_id,
    normalized_text,
    fingerprint,
    reason,
    retired_at,
    expires_at
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(agent_id)::text,
    sqlc.arg(normalized_text)::text,
    sqlc.arg(fingerprint)::text,
    sqlc.arg(reason)::text,
    sqlc.arg(retired_at)::timestamptz,
    sqlc.arg(expires_at)::timestamptz
)
ON CONFLICT (agent_id, fingerprint) DO UPDATE
SET normalized_text = EXCLUDED.normalized_text,
    reason = EXCLUDED.reason,
    retired_at = GREATEST(agent_memory_retired_entries.retired_at, EXCLUDED.retired_at),
    expires_at = GREATEST(agent_memory_retired_entries.expires_at, EXCLUDED.expires_at);

-- name: ListActiveAgentMemoryRetiredEntries :many
SELECT id, agent_id, normalized_text, fingerprint, reason, retired_at, expires_at
FROM agent_memory_retired_entries
WHERE agent_id = sqlc.arg(agent_id)::text
  AND expires_at > clock_timestamp()
ORDER BY retired_at DESC, id DESC
LIMIT 500;

-- name: DeleteExpiredAgentMemoryRetiredEntriesForAgent :execrows
DELETE FROM agent_memory_retired_entries
WHERE agent_id = sqlc.arg(agent_id)::text
  AND expires_at <= clock_timestamp();

-- name: ListWorkItemAssociatedAgentManagementIDs :many
SELECT DISTINCT reg.agent_management_id::text AS agent_management_id
FROM agent_registrations reg
WHERE reg.tenant_id = sqlc.arg(tenant_id)::text
  AND reg.status = 'active'
  AND (
      EXISTS (
          SELECT 1
          FROM work_item_assignments assignment
          WHERE assignment.work_item_id = sqlc.arg(work_item_id)::text
            AND assignment.tenant_id = sqlc.arg(tenant_id)::text
            AND assignment.actor_id = reg.actor_id
      )
      OR EXISTS (
          SELECT 1
          FROM task_execution_generations generation
          WHERE generation.task_id = sqlc.arg(work_item_id)::text
            AND generation.tenant_id = sqlc.arg(tenant_id)::text
            AND generation.result_agent_actor_id = reg.actor_id
      )
      OR EXISTS (
          SELECT 1
          FROM task_execution_participants participant
          WHERE participant.task_id = sqlc.arg(work_item_id)::text
            AND participant.tenant_id = sqlc.arg(tenant_id)::text
            AND participant.agent_management_id = reg.agent_management_id
      )
  )
ORDER BY reg.agent_management_id ASC;
