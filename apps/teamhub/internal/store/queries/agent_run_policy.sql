-- name: GetRoomDocumentCommentThreadDocumentID :one
SELECT document_id
FROM room_document_comment_threads
WHERE id = sqlc.arg(thread_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: HasActiveDefaultLocalRunForTarget :one
SELECT EXISTS(
    SELECT 1
    FROM agent_local_runs run
    JOIN agent_execution_contexts exec ON exec.context_key = run.context_key
    WHERE exec.tenant_id = sqlc.arg(tenant_id)::text
      AND exec.agent_actor_id = sqlc.arg(agent_actor_id)::text
      AND run.status = 'running'
      AND run.policy_mode = 'default'
      AND (
          (sqlc.arg(target_kind)::text = 'room' AND exec.context_kind = 'meta' AND exec.room_id = sqlc.arg(target_id)::text)
          OR (sqlc.arg(target_kind)::text = 'task' AND exec.context_kind = 'alter_ego' AND exec.task_id = sqlc.arg(target_id)::text)
          OR (sqlc.arg(target_kind)::text = 'document' AND exec.context_kind = 'document' AND exec.document_id = sqlc.arg(target_id)::text)
      )
)::boolean AS has_active_default_run;

-- name: GetActiveReadOnlySweepLocalRunID :one
SELECT run.run_id
FROM agent_local_runs run
JOIN agent_execution_contexts exec ON exec.context_key = run.context_key
WHERE exec.tenant_id = sqlc.arg(tenant_id)::text
  AND exec.agent_actor_id = sqlc.arg(agent_actor_id)::text
  AND run.status = 'running'
  AND run.policy_mode = 'read_only_sweep'
  AND (
      sqlc.arg(target_kind)::text = ''
      OR (sqlc.arg(target_kind)::text = 'room' AND exec.context_kind = 'meta' AND exec.room_id = sqlc.arg(target_id)::text)
      OR (sqlc.arg(target_kind)::text = 'task' AND exec.context_kind = 'alter_ego' AND exec.task_id = sqlc.arg(target_id)::text)
      OR (sqlc.arg(target_kind)::text = 'document' AND exec.context_kind = 'document' AND exec.document_id = sqlc.arg(target_id)::text)
  )
ORDER BY run.started_at DESC NULLS LAST, run.run_id DESC
LIMIT 1;
