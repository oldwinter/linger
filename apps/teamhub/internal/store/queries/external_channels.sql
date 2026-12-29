-- name: AuthorizeExternalChannelRead :one
SELECT registration.actor_id,
       registration.tenant_id,
       registration.agent_management_id,
       COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)::text AS sponsor_actor_id,
       agent.display_name AS agent_display_name,
       caller.id AS caller_actor_id
FROM agent_registrations registration
JOIN actors agent
  ON agent.id = registration.actor_id
 AND agent.tenant_id = registration.tenant_id
JOIN actors caller
  ON caller.tenant_id = registration.tenant_id
WHERE registration.actor_id = sqlc.arg(agent_actor_id)::text
  AND registration.tenant_id = sqlc.arg(tenant_id)::text
  AND registration.status = 'active'
  AND registration.agent_type IN ('general', 'anotherme')
  AND caller.account_id = sqlc.arg(account_id)::text
  AND caller.kind = 'human'
  AND (
      COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = caller.id
      OR (registration.agent_type = 'general' AND registration.visibility_scope = 'workspace')
  );

-- name: AuthorizeExternalChannelWrite :one
SELECT registration.actor_id,
       registration.tenant_id,
       registration.agent_management_id,
       COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)::text AS sponsor_actor_id,
       agent.display_name AS agent_display_name,
       caller.id AS caller_actor_id
FROM agent_registrations registration
JOIN actors agent
  ON agent.id = registration.actor_id
 AND agent.tenant_id = registration.tenant_id
JOIN actors caller
  ON caller.tenant_id = registration.tenant_id
WHERE registration.actor_id = sqlc.arg(agent_actor_id)::text
  AND registration.tenant_id = sqlc.arg(tenant_id)::text
  AND registration.status = 'active'
  AND registration.agent_type IN ('general', 'anotherme')
  AND caller.account_id = sqlc.arg(account_id)::text
  AND caller.kind = 'human'
  AND COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id) = caller.id;

-- name: GetExternalChannelAgentInfo :one
SELECT registration.actor_id,
       registration.tenant_id,
       registration.agent_management_id,
       COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)::text AS sponsor_actor_id,
       agent.display_name AS agent_display_name
FROM agent_registrations registration
JOIN actors agent
  ON agent.id = registration.actor_id
 AND agent.tenant_id = registration.tenant_id
WHERE registration.actor_id = sqlc.arg(agent_actor_id)::text
  AND registration.tenant_id = sqlc.arg(tenant_id)::text
  AND registration.status = 'active';

-- name: CountActiveExternalAskersForAgent :one
SELECT count(*)::bigint
FROM agent_external_askers
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
  AND status = 'active';

-- name: GetExternalAskerByIdentity :one
SELECT id, tenant_id, agent_actor_id, provider, workspace_id, external_user_id,
       display_name, granted_by_actor_id, status, created_at, updated_at, revoked_at
FROM agent_external_askers
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
  AND provider = sqlc.arg(provider)::text
  AND workspace_id = sqlc.arg(workspace_id)::text
  AND external_user_id = sqlc.arg(external_user_id)::text;

-- name: GetExternalAskerByID :one
SELECT id, tenant_id, agent_actor_id, provider, workspace_id, external_user_id,
       display_name, granted_by_actor_id, status, created_at, updated_at, revoked_at
FROM agent_external_askers
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text;

-- name: ListExternalAskersForAgent :many
SELECT id, tenant_id, agent_actor_id, provider, workspace_id, external_user_id,
       display_name, granted_by_actor_id, status, created_at, updated_at, revoked_at
FROM agent_external_askers
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
  AND (sqlc.arg(include_revoked)::boolean OR status = 'active')
ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, created_at DESC, id DESC;

-- name: UpsertExternalAsker :one
INSERT INTO agent_external_askers (
    id, tenant_id, agent_actor_id, provider, workspace_id, external_user_id,
    display_name, granted_by_actor_id, status, revoked_at
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(agent_actor_id)::text,
    sqlc.arg(provider)::text,
    sqlc.arg(workspace_id)::text,
    sqlc.arg(external_user_id)::text,
    sqlc.arg(display_name)::text,
    sqlc.arg(granted_by_actor_id)::text,
    'active',
    NULL
)
ON CONFLICT (tenant_id, agent_actor_id, provider, workspace_id, external_user_id)
DO UPDATE SET
    display_name = CASE
        WHEN EXCLUDED.display_name <> '' THEN EXCLUDED.display_name
        ELSE agent_external_askers.display_name
    END,
    granted_by_actor_id = EXCLUDED.granted_by_actor_id,
    status = 'active',
    revoked_at = NULL,
    updated_at = now()
RETURNING id, tenant_id, agent_actor_id, provider, workspace_id, external_user_id,
          display_name, granted_by_actor_id, status, created_at, updated_at, revoked_at;

-- name: RevokeExternalAskerByID :one
UPDATE agent_external_askers
SET status = 'revoked',
    revoked_at = now(),
    updated_at = now()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
  AND status = 'active'
RETURNING id, tenant_id, agent_actor_id, provider, workspace_id, external_user_id,
          display_name, granted_by_actor_id, status, created_at, updated_at, revoked_at;

-- name: RevokeExternalAskerByIdentity :one
UPDATE agent_external_askers
SET status = 'revoked',
    revoked_at = now(),
    updated_at = now()
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
  AND provider = sqlc.arg(provider)::text
  AND workspace_id = sqlc.arg(workspace_id)::text
  AND external_user_id = sqlc.arg(external_user_id)::text
  AND status = 'active'
RETURNING id, tenant_id, agent_actor_id, provider, workspace_id, external_user_id,
          display_name, granted_by_actor_id, status, created_at, updated_at, revoked_at;

-- name: ListExternalChannelBindingsForAgent :many
SELECT id, tenant_id, agent_actor_id, provider, workspace_id, workspace_name,
       external_bot_id, external_bot_handle, owner_external_user_id, default_room_id,
       relay_route_id, credentials_ciphertext, credential_metadata_json,
       mirror_owner_replies, enabled, created_by_actor_id, created_at, updated_at, revision
FROM external_channel_bindings
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
ORDER BY created_at DESC, id DESC;

-- name: GetExternalChannelBindingByID :one
SELECT id, tenant_id, agent_actor_id, provider, workspace_id, workspace_name,
       external_bot_id, external_bot_handle, owner_external_user_id, default_room_id,
       relay_route_id, credentials_ciphertext, credential_metadata_json,
       mirror_owner_replies, enabled, created_by_actor_id, created_at, updated_at, revision
FROM external_channel_bindings
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text;

-- name: GetExternalChannelBindingByRelayRoute :one
SELECT id, tenant_id, agent_actor_id, provider, workspace_id, workspace_name,
       external_bot_id, external_bot_handle, owner_external_user_id, default_room_id,
       relay_route_id, credentials_ciphertext, credential_metadata_json,
       mirror_owner_replies, enabled, created_by_actor_id, created_at, updated_at, revision
FROM external_channel_bindings
WHERE relay_route_id = sqlc.arg(relay_route_id)::text;

-- name: InsertExternalChannelBinding :one
INSERT INTO external_channel_bindings (
    id, tenant_id, agent_actor_id, provider, workspace_id, workspace_name,
    external_bot_id, external_bot_handle, owner_external_user_id, default_room_id,
    relay_route_id, credentials_ciphertext, credential_metadata_json,
    mirror_owner_replies, enabled, created_by_actor_id
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(agent_actor_id)::text,
    sqlc.arg(provider)::text,
    sqlc.arg(workspace_id)::text,
    sqlc.arg(workspace_name)::text,
    sqlc.arg(external_bot_id)::text,
    sqlc.arg(external_bot_handle)::text,
    sqlc.arg(owner_external_user_id)::text,
    sqlc.narg(default_room_id)::text,
    sqlc.arg(relay_route_id)::text,
    sqlc.narg(credentials_ciphertext)::bytea,
    sqlc.arg(credential_metadata_json)::jsonb,
    sqlc.arg(mirror_owner_replies)::boolean,
    sqlc.arg(enabled)::boolean,
    sqlc.arg(created_by_actor_id)::text
)
RETURNING id, tenant_id, agent_actor_id, provider, workspace_id, workspace_name,
          external_bot_id, external_bot_handle, owner_external_user_id, default_room_id,
          relay_route_id, credentials_ciphertext, credential_metadata_json,
          mirror_owner_replies, enabled, created_by_actor_id, created_at, updated_at, revision;

-- name: UpdateExternalChannelBinding :one
UPDATE external_channel_bindings
SET workspace_name = sqlc.arg(workspace_name)::text,
    external_bot_id = sqlc.arg(external_bot_id)::text,
    external_bot_handle = sqlc.arg(external_bot_handle)::text,
    owner_external_user_id = sqlc.arg(owner_external_user_id)::text,
    default_room_id = sqlc.narg(default_room_id)::text,
    credentials_ciphertext = sqlc.narg(credentials_ciphertext)::bytea,
    credential_metadata_json = sqlc.arg(credential_metadata_json)::jsonb,
    mirror_owner_replies = sqlc.arg(mirror_owner_replies)::boolean,
    enabled = sqlc.arg(enabled)::boolean,
    revision = revision + 1,
    updated_at = clock_timestamp()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
RETURNING id, tenant_id, agent_actor_id, provider, workspace_id, workspace_name,
          external_bot_id, external_bot_handle, owner_external_user_id, default_room_id,
          relay_route_id, credentials_ciphertext, credential_metadata_json,
          mirror_owner_replies, enabled, created_by_actor_id, created_at, updated_at, revision;

-- name: DeleteExternalChannelBinding :execrows
DELETE FROM external_channel_bindings
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text;

-- name: GetExternalConversationLinkByThread :one
SELECT id, tenant_id, binding_id, agent_actor_id, provider, workspace_id,
       channel_id, thread_id, room_id, thread_root_message_id, task_id,
       trigger_external_user_id, trigger_display_name, triggered_by_owner,
       external_url, muted_at, muted_by_actor_id, last_inbound_at, last_outbound_at,
       created_at, updated_at
FROM external_conversation_links
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
  AND provider = sqlc.arg(provider)::text
  AND workspace_id = sqlc.arg(workspace_id)::text
  AND channel_id = sqlc.arg(channel_id)::text
  AND thread_id = sqlc.arg(thread_id)::text;

-- name: GetExternalConversationLinkByID :one
SELECT id, tenant_id, binding_id, agent_actor_id, provider, workspace_id,
       channel_id, thread_id, room_id, thread_root_message_id, task_id,
       trigger_external_user_id, trigger_display_name, triggered_by_owner,
       external_url, muted_at, muted_by_actor_id, last_inbound_at, last_outbound_at,
       created_at, updated_at
FROM external_conversation_links
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text;

-- name: ListExternalConversationLinksForAgent :many
SELECT id, tenant_id, binding_id, agent_actor_id, provider, workspace_id,
       channel_id, thread_id, room_id, thread_root_message_id, task_id,
       trigger_external_user_id, trigger_display_name, triggered_by_owner,
       external_url, muted_at, muted_by_actor_id, last_inbound_at, last_outbound_at,
       created_at, updated_at
FROM external_conversation_links
WHERE tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
  AND (sqlc.arg(include_muted)::boolean OR muted_at IS NULL)
  AND (sqlc.arg(work_item_id)::text = '' OR task_id = sqlc.arg(work_item_id)::text)
ORDER BY updated_at DESC, id DESC
LIMIT sqlc.arg(page_limit)::int;

-- name: FindActiveNonOwnerExternalLinkForContext :one
SELECT link.id, link.tenant_id, link.agent_actor_id, link.provider, link.workspace_id,
       link.channel_id, link.thread_id, link.room_id, link.task_id,
       link.trigger_external_user_id, link.trigger_display_name, link.triggered_by_owner,
       agent.display_name AS agent_display_name
FROM external_conversation_links link
JOIN actors agent
  ON agent.id = link.agent_actor_id
 AND agent.tenant_id = link.tenant_id
WHERE link.tenant_id = sqlc.arg(tenant_id)::text
  AND link.agent_actor_id = sqlc.arg(agent_actor_id)::text
  AND link.triggered_by_owner = false
  AND (
      (sqlc.arg(task_id)::text <> '' AND link.task_id = sqlc.arg(task_id)::text)
      OR (sqlc.arg(room_id)::text <> '' AND link.room_id = sqlc.arg(room_id)::text)
  )
ORDER BY link.updated_at DESC, link.id DESC
LIMIT 1;

-- name: UpsertExternalConversationLink :one
INSERT INTO external_conversation_links (
    id, tenant_id, binding_id, agent_actor_id, provider, workspace_id,
    channel_id, thread_id, room_id, thread_root_message_id, task_id,
    trigger_external_user_id, trigger_display_name, triggered_by_owner,
    external_url, last_inbound_at
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.narg(binding_id)::text,
    sqlc.arg(agent_actor_id)::text,
    sqlc.arg(provider)::text,
    sqlc.arg(workspace_id)::text,
    sqlc.arg(channel_id)::text,
    sqlc.arg(thread_id)::text,
    sqlc.arg(room_id)::text,
    sqlc.narg(thread_root_message_id)::text,
    sqlc.narg(task_id)::text,
    sqlc.arg(trigger_external_user_id)::text,
    sqlc.arg(trigger_display_name)::text,
    sqlc.arg(triggered_by_owner)::boolean,
    sqlc.arg(external_url)::text,
    now()
)
ON CONFLICT (tenant_id, agent_actor_id, provider, workspace_id, channel_id, thread_id)
DO UPDATE SET
    binding_id = COALESCE(EXCLUDED.binding_id, external_conversation_links.binding_id),
    room_id = EXCLUDED.room_id,
    thread_root_message_id = COALESCE(external_conversation_links.thread_root_message_id, EXCLUDED.thread_root_message_id),
    task_id = COALESCE(EXCLUDED.task_id, external_conversation_links.task_id),
    trigger_external_user_id = EXCLUDED.trigger_external_user_id,
    trigger_display_name = EXCLUDED.trigger_display_name,
    triggered_by_owner = EXCLUDED.triggered_by_owner,
    external_url = CASE
        WHEN EXCLUDED.external_url <> '' THEN EXCLUDED.external_url
        ELSE external_conversation_links.external_url
    END,
    last_inbound_at = now(),
    updated_at = now()
RETURNING id, tenant_id, binding_id, agent_actor_id, provider, workspace_id,
          channel_id, thread_id, room_id, thread_root_message_id, task_id,
          trigger_external_user_id, trigger_display_name, triggered_by_owner,
          external_url, muted_at, muted_by_actor_id, last_inbound_at, last_outbound_at,
          created_at, updated_at;

-- name: BindExternalConversationLinkWorkItem :one
UPDATE external_conversation_links
SET task_id = sqlc.arg(work_item_id)::text,
    room_id = CASE
        WHEN sqlc.arg(resolved_room_id)::text <> '' THEN sqlc.arg(resolved_room_id)::text
        ELSE room_id
    END,
    updated_at = now()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
RETURNING id, tenant_id, binding_id, agent_actor_id, provider, workspace_id,
          channel_id, thread_id, room_id, thread_root_message_id, task_id,
          trigger_external_user_id, trigger_display_name, triggered_by_owner,
          external_url, muted_at, muted_by_actor_id, last_inbound_at, last_outbound_at,
          created_at, updated_at;

-- name: MuteExternalConversationLink :one
UPDATE external_conversation_links
SET muted_at = COALESCE(muted_at, now()),
    muted_by_actor_id = sqlc.arg(muted_by_actor_id)::text,
    updated_at = now()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
RETURNING id, tenant_id, binding_id, agent_actor_id, provider, workspace_id,
          channel_id, thread_id, room_id, thread_root_message_id, task_id,
          trigger_external_user_id, trigger_display_name, triggered_by_owner,
          external_url, muted_at, muted_by_actor_id, last_inbound_at, last_outbound_at,
          created_at, updated_at;

-- name: UnmuteExternalConversationLink :one
UPDATE external_conversation_links
SET muted_at = NULL,
    muted_by_actor_id = NULL,
    updated_at = now()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
  AND agent_actor_id = sqlc.arg(agent_actor_id)::text
RETURNING id, tenant_id, binding_id, agent_actor_id, provider, workspace_id,
          channel_id, thread_id, room_id, thread_root_message_id, task_id,
          trigger_external_user_id, trigger_display_name, triggered_by_owner,
          external_url, muted_at, muted_by_actor_id, last_inbound_at, last_outbound_at,
          created_at, updated_at;

-- name: IsExternalThreadMutedForTenant :one
SELECT EXISTS (
  SELECT 1
  FROM external_conversation_links
  WHERE tenant_id = sqlc.arg(tenant_id)::text
    AND provider = sqlc.arg(provider)::text
    AND channel_id = sqlc.arg(channel_id)::text
    AND thread_id = sqlc.arg(thread_id)::text
    AND muted_at IS NOT NULL
)::boolean;

-- name: TouchExternalConversationLinkOutbound :exec
UPDATE external_conversation_links
SET last_outbound_at = now(),
    updated_at = now()
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: InsertExternalConversationContext :one
INSERT INTO external_conversation_context (
    id, link_id, tenant_id, external_user_id, display_name,
    external_message_id, body, can_authorize
)
VALUES (
    sqlc.arg(id)::text,
    sqlc.arg(link_id)::text,
    sqlc.arg(tenant_id)::text,
    sqlc.arg(external_user_id)::text,
    sqlc.arg(display_name)::text,
    sqlc.arg(external_message_id)::text,
    sqlc.arg(body)::text,
    false
)
RETURNING id, link_id, tenant_id, external_user_id, display_name,
          external_message_id, body, can_authorize, received_at;

-- name: ListExternalConversationContext :many
SELECT id, link_id, tenant_id, external_user_id, display_name,
       external_message_id, body, can_authorize, received_at
FROM external_conversation_context
WHERE link_id = sqlc.arg(link_id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text
ORDER BY received_at DESC, id DESC
LIMIT sqlc.arg(page_limit)::int;

-- name: GetWorkItemExternalTaint :one
SELECT external_taint
FROM work_items
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: SetWorkItemExternalTaint :exec
UPDATE work_items
SET external_taint = sqlc.arg(external_taint)::jsonb
WHERE id = sqlc.arg(id)::text
  AND tenant_id = sqlc.arg(tenant_id)::text;

-- name: ClaimExternalChannelInboundDedupe :execrows
INSERT INTO external_channel_inbound_dedupes (binding_id, dedupe_key, received_at)
VALUES (
    sqlc.arg(binding_id)::text,
    sqlc.arg(dedupe_key)::text,
    sqlc.arg(received_at)::timestamptz
)
ON CONFLICT (binding_id, dedupe_key) DO NOTHING;

-- name: PruneExternalChannelInboundDedupes :exec
DELETE FROM external_channel_inbound_dedupes
WHERE received_at < sqlc.arg(cutoff)::timestamptz;
