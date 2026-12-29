-- name: GetAgentRunStatusRoomID :one
-- Resolves a Run's immutable status Room before acquiring the Room lock,
-- avoiding a full GetAgentRunStatus evaluation until after the lock is held.
SELECT status_room_id::text AS status_room_id
FROM agent_local_runs
WHERE run_id=sqlc.arg(run_id)::text AND status_room_id IS NOT NULL;
