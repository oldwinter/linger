-- name: MessageDeliveredOnlyToComputer :one
-- Check the actual Inbox fan-out inside the publishing transaction, including
-- implicit recipients, direct chats and steers. An empty delivery is a failure.
SELECT COALESCE(bool_and(
    registration.actor_id IS NOT NULL
    AND registration.computer_id IS NOT DISTINCT FROM sqlc.arg(computer_id)::text
    AND COALESCE(
        NULLIF(registration.user_artifact_owner_actor_id, ''),
        NULLIF(registration.represented_human_actor_id, ''),
        registration.created_by_actor_id
    ) = sqlc.arg(owner_actor_id)::text
    AND registration.status = 'active'
    AND input.payload #>> '{acceptedNotification,messages,0,runtimeDirectives,target_computer_id}'
        IS NOT DISTINCT FROM sqlc.arg(computer_id)::text
), false)::boolean
FROM agent_runtime_inputs input
JOIN agent_execution_contexts context ON context.context_key = input.context_key
LEFT JOIN agent_registrations registration
  ON registration.actor_id = context.agent_actor_id AND registration.tenant_id = context.tenant_id
WHERE input.source_message_id = sqlc.arg(message_id)::text
  AND input.source_kind = 'inbox'
  AND context.tenant_id = sqlc.arg(tenant_id)::text;

-- name: FlushRoomMessageRecipients :exec
-- Run the deferred Room Event trigger before checking the destinations.
SET CONSTRAINTS ALL IMMEDIATE;
