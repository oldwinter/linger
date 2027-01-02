-- Both creation paths write an Agent through these two inserts. A retry that
-- finds the rows already written reads them back instead.

-- name: CreateAgentActor :execrows
INSERT INTO actors(id,tenant_id,kind,display_name,handle)
VALUES(sqlc.arg(id)::text,sqlc.arg(tenant_id)::text,'agent',sqlc.arg(display_name)::text,sqlc.narg(handle))
ON CONFLICT (id) DO NOTHING;

-- name: CreateAgentRegistration :one
INSERT INTO agent_registrations(
    actor_id,tenant_id,agent_management_id,status,description,avatar_key,instructions,
    runtime_model,runtime_reasoning_effort,computer_id,local_runtime_type,workspace_grant_id,
    created_by_actor_id,visibility_scope,agent_type,represented_human_actor_id,receives_all_messages,
    follows_another_me_runtime,helper_purpose,helper_rule
)
VALUES(
    sqlc.arg(actor_id)::text,sqlc.arg(tenant_id)::text,sqlc.arg(agent_management_id)::text,'active',
    sqlc.arg(description)::text,sqlc.narg(avatar_key)::text,sqlc.arg(instructions)::text,
    sqlc.arg(runtime_model)::text,sqlc.narg(runtime_reasoning_effort)::text,
    sqlc.arg(computer_id)::text,sqlc.arg(local_runtime_type)::text,sqlc.arg(workspace_grant_id)::text,
    sqlc.arg(created_by_actor_id)::text,sqlc.arg(visibility_scope)::text,sqlc.arg(agent_type)::text,
    sqlc.narg(represented_human_actor_id)::text,sqlc.arg(receives_all_messages)::boolean,
    sqlc.arg(follows_another_me_runtime)::boolean,
    sqlc.narg(helper_purpose)::text,sqlc.arg(helper_rule)::text
)
ON CONFLICT (actor_id) DO NOTHING
-- Registration reads name their columns so the avatar image and template
-- Routines are never loaded with them.
RETURNING actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,
          created_at,updated_at,computer_id,local_runtime_type,workspace_grant_id,visibility_scope,
          description,configuration_revision,agent_type,represented_human_actor_id,
          user_artifact_owner_actor_id,runtime_reasoning_effort,avatar_key,
          runtime_configuration_revision,assignment_revision,follows_another_me_runtime,
          archived_at,archived_by_actor_id,helper_purpose,helper_rule;

-- name: GetAgentRegistration :one
SELECT actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,
       created_at,updated_at,computer_id,local_runtime_type,workspace_grant_id,visibility_scope,
       description,configuration_revision,agent_type,represented_human_actor_id,
       user_artifact_owner_actor_id,runtime_reasoning_effort,avatar_key,
       runtime_configuration_revision,assignment_revision,follows_another_me_runtime,
       archived_at,archived_by_actor_id,helper_purpose,helper_rule
FROM agent_registrations
WHERE actor_id=sqlc.arg(actor_id)::text AND tenant_id=sqlc.arg(tenant_id)::text;

-- name: GetAgentRegistrationByActor :one
SELECT actor_id,tenant_id,agent_management_id,status,description,avatar_key,configuration_revision,instructions,runtime_model,runtime_reasoning_effort,
       computer_id,local_runtime_type,workspace_grant_id,
       created_by_actor_id,visibility_scope,agent_type,created_at,updated_at,follows_another_me_runtime,
       archived_at,archived_by_actor_id,helper_purpose,helper_rule
FROM agent_registrations
WHERE actor_id=$1 AND tenant_id=$2;

-- name: GetAgentRegistrationForDeletion :one
SELECT actor_id,tenant_id,agent_management_id,status,description,avatar_key,configuration_revision,instructions,runtime_model,runtime_reasoning_effort,
       computer_id,local_runtime_type,workspace_grant_id,
       created_by_actor_id,visibility_scope,agent_type,created_at,updated_at,
       archived_at,archived_by_actor_id,helper_purpose,helper_rule
FROM agent_registrations
WHERE actor_id=$1 AND tenant_id=$2
FOR UPDATE;

-- name: RevokeAgentRegistration :execrows
UPDATE agent_registrations
SET status='revoked',archived_at=NULL,archived_by_actor_id=NULL,updated_at=now()
WHERE actor_id=$1 AND tenant_id=$2 AND status IN ('active','archived');

-- name: HasPendingAgentLocalWork :one
-- Work a Computer holds: running Runs and their steers. Queued Runs belong to
-- no Computer and run after the update.
SELECT EXISTS (
  SELECT 1 FROM agent_execution_contexts context
  WHERE context.tenant_id=$1 AND context.agent_actor_id=$2
    AND (EXISTS (SELECT 1 FROM agent_local_runs run
                 WHERE run.context_key=context.context_key AND run.status='running')
      OR EXISTS (SELECT 1 FROM agent_runtime_inputs input
                 WHERE input.context_key=context.context_key AND input.status='steering'))
);

-- name: CountLocalAgentRegistrationsByComputer :one
SELECT count(*)
FROM agent_registrations
WHERE tenant_id=sqlc.arg(tenant_id)::text
  AND computer_id=sqlc.arg(computer_id)::text
  AND status<>'revoked';

-- name: ListAgentRoomIDsForDeletion :many
SELECT membership.room_id
FROM room_members membership
JOIN rooms r ON r.id = membership.room_id
WHERE membership.tenant_id=$1 AND membership.actor_id=$2
  AND NOT EXISTS (
    SELECT 1 FROM rooms direct
    LEFT JOIN rooms parent
      ON parent.id=direct.side_chat_of_room_id
     AND parent.tenant_id=direct.tenant_id
    WHERE direct.id=membership.room_id
      AND (
        direct.direct_agent_actor_id IS NOT NULL
        OR (
          direct.side_chat_of_room_id IS NOT NULL
          AND (direct.side_chat_kind='btw' OR parent.direct_agent_actor_id IS NOT NULL)
        )
      )
  )
ORDER BY (r.side_chat_of_room_id IS NULL AND r.parent_room_id IS NULL) DESC,
         (r.parent_room_id IS NULL) DESC,
         membership.room_id ASC;

-- name: ListAgentRoomIDsForPendingDecisionCheck :many
SELECT membership.room_id
FROM room_members membership
JOIN rooms r ON r.id = membership.room_id
WHERE membership.tenant_id=$1 AND membership.actor_id=$2
ORDER BY (r.side_chat_of_room_id IS NULL AND r.parent_room_id IS NULL) DESC,
         (r.parent_room_id IS NULL) DESC,
         membership.room_id ASC;

-- name: GetActiveAgentRegistrationForAdmission :one
SELECT actor_id,tenant_id,agent_management_id,status,description,avatar_key,configuration_revision,instructions,runtime_model,runtime_reasoning_effort,
       computer_id,local_runtime_type,workspace_grant_id,
       created_by_actor_id,represented_human_actor_id,user_artifact_owner_actor_id,visibility_scope,agent_type,created_at,updated_at
FROM agent_registrations
WHERE actor_id=$1 AND tenant_id=$2 AND status='active'
FOR SHARE;

-- name: GetActiveAgentRegistrationByExternalID :one
SELECT actor_id,tenant_id,agent_management_id,status,description,avatar_key,configuration_revision,instructions,runtime_model,runtime_reasoning_effort,
       computer_id,local_runtime_type,workspace_grant_id,
       created_by_actor_id,visibility_scope,agent_type,created_at,updated_at
FROM agent_registrations
WHERE agent_management_id=$1 AND status='active';

-- name: GetAgentRegistrationForIdentityByExternalID :one
SELECT actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,
       created_at,updated_at,computer_id,local_runtime_type,workspace_grant_id,visibility_scope,
       description,configuration_revision,agent_type,represented_human_actor_id,
       user_artifact_owner_actor_id,runtime_reasoning_effort,avatar_key,
       runtime_configuration_revision,assignment_revision,follows_another_me_runtime,
       archived_at,archived_by_actor_id,helper_purpose,helper_rule
FROM agent_registrations
WHERE agent_management_id=$1 AND status='active';

-- name: GetAnotherMeRepresentedHumanIdentityByExternalID :one
SELECT human.id AS actor_id,
       human.display_name,
       -- Version 0 means the Human has no memory.md yet.
       COALESCE(memory.version, 0)::integer AS memory_version,
       COALESCE(memory.markdown, '')::text AS memory_markdown
FROM agent_registrations registration
JOIN actors human
  ON human.id=registration.represented_human_actor_id
 AND human.tenant_id=registration.tenant_id
 AND human.kind='human'
LEFT JOIN LATERAL (
    SELECT revision.version, revision.markdown
    FROM user_memory_revisions revision
    WHERE revision.tenant_id=registration.tenant_id
      AND revision.owner_actor_id=registration.represented_human_actor_id
    ORDER BY revision.version DESC
    LIMIT 1
) memory ON true
WHERE registration.agent_management_id=$1
  AND registration.status='active'
  AND registration.agent_type='anotherme';

-- name: AgentRegistrationCursorExists :one
SELECT EXISTS (
  SELECT 1 FROM agent_registrations registration
  JOIN actors agent
    ON agent.id=registration.actor_id AND agent.tenant_id=registration.tenant_id
  JOIN actors caller
    ON caller.tenant_id=registration.tenant_id
   AND caller.account_id=sqlc.arg(account_id)::text
   AND caller.kind='human'
  WHERE registration.actor_id=sqlc.arg(actor_id)::text
    AND registration.tenant_id=sqlc.arg(tenant_id)::text
    AND (
      (
        sqlc.arg(status_filter)::text IN ('', 'active')
        AND registration.status='active'
        AND (
          registration.visibility_scope='workspace' OR
          COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)=caller.id OR
          EXISTS (
            SELECT 1
            FROM active_room_members caller_membership
            JOIN active_room_members agent_membership
              ON agent_membership.room_id=caller_membership.room_id
             AND agent_membership.actor_id=registration.actor_id
            WHERE caller_membership.actor_id=caller.id
          )
        )
      )
      OR (
        sqlc.arg(status_filter)::text='archived'
        AND registration.status='archived'
        AND COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)=caller.id
      )
      OR (
        sqlc.arg(status_filter)::text='all'
        AND (
          (
            registration.status='active'
            AND (
              registration.visibility_scope='workspace' OR
              COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)=caller.id OR
              EXISTS (
                SELECT 1
                FROM active_room_members caller_membership
                JOIN active_room_members agent_membership
                  ON agent_membership.room_id=caller_membership.room_id
                 AND agent_membership.actor_id=registration.actor_id
                WHERE caller_membership.actor_id=caller.id
              )
            )
          )
          OR (
            registration.status='archived'
            AND COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)=caller.id
          )
        )
      )
    )
    AND (
      sqlc.arg(purpose_filter)::text='' OR
      registration.helper_purpose=sqlc.arg(purpose_filter)::text
    )
    AND (
      sqlc.arg(search_query)::text='' OR
      strpos(lower(agent.display_name), lower(sqlc.arg(search_query)::text))>0 OR
      strpos(lower(registration.description), lower(sqlc.arg(search_query)::text))>0 OR
      strpos(lower(coalesce(agent.handle, '')), lower(sqlc.arg(search_query)::text))>0 OR
      (
        COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)=caller.id AND (
          strpos(
            lower(registration.helper_rule),
            lower(sqlc.arg(search_query)::text)
          )>0 OR
          EXISTS (
            SELECT 1
            FROM agent_knowledge_sources ks
            WHERE ks.tenant_id=registration.tenant_id
              AND ks.agent_actor_id=registration.actor_id
              AND strpos(
                lower(ks.title),
                lower(sqlc.arg(search_query)::text)
              )>0
          )
        )
      )
    )
);

-- name: ListTenantAgentsForAccount :many
SELECT registration.actor_id,
       registration.tenant_id,
       registration.agent_management_id,
       registration.status,
       registration.description,
       registration.avatar_key,
       registration.configuration_revision,
       registration.instructions,
       registration.runtime_model,
       registration.runtime_reasoning_effort,
       registration.computer_id,
       registration.local_runtime_type,
       registration.workspace_grant_id,
       registration.created_by_actor_id,
       registration.visibility_scope,
       registration.agent_type,
       registration.created_at,
       registration.updated_at,
       registration.archived_at,
       registration.helper_purpose,
       CASE
         WHEN COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)=caller.id
         THEN registration.helper_rule
         ELSE ''
       END::text AS helper_rule,
       coalesce(direct_room.id, '')::text AS direct_room_id,
       agent.kind AS agent_kind,
       agent.display_name AS agent_display_name,
       agent.account_id AS agent_account_id,
       agent.handle AS agent_handle,
       agent.created_at AS agent_created_at,
       creator.kind AS creator_kind,
       creator.display_name AS creator_display_name,
       creator.account_id AS creator_account_id,
       creator.handle AS creator_handle,
       creator.created_at AS creator_created_at,
       coalesce(active_tasks.count,0)::bigint AS active_task_count
FROM agent_registrations registration
JOIN actors agent
  ON agent.id=registration.actor_id AND agent.tenant_id=registration.tenant_id
JOIN actors creator
  ON creator.id=registration.created_by_actor_id AND creator.tenant_id=registration.tenant_id
JOIN actors caller
  ON caller.tenant_id=registration.tenant_id
 AND caller.account_id=sqlc.arg(account_id)::text
 AND caller.kind='human'
LEFT JOIN rooms direct_room
  ON direct_room.tenant_id=registration.tenant_id
 AND direct_room.direct_human_actor_id=caller.id
 AND direct_room.direct_agent_actor_id=registration.actor_id
 AND direct_room.deletion_started_at IS NULL
 AND direct_room.deleted_at IS NULL
LEFT JOIN LATERAL (
  SELECT count(*)::bigint AS count
  FROM task_execution_participants participant
  JOIN work_items item
    ON item.id=participant.task_id AND item.tenant_id=participant.tenant_id
   AND item.task_execution_generation=participant.generation
  WHERE participant.tenant_id=registration.tenant_id
    AND participant.actor_id=registration.actor_id
    AND item.task_execution_status='running'
) active_tasks ON true
WHERE registration.tenant_id=sqlc.arg(tenant_id)::text
  AND (
    (
      sqlc.arg(status_filter)::text IN ('', 'active')
      AND registration.status='active'
      AND (
        registration.visibility_scope='workspace' OR
        COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)=caller.id OR
        EXISTS (
          SELECT 1
          FROM active_room_members caller_membership
          JOIN active_room_members agent_membership
            ON agent_membership.room_id=caller_membership.room_id
           AND agent_membership.actor_id=registration.actor_id
          WHERE caller_membership.actor_id=caller.id
        )
      )
    )
    OR (
      sqlc.arg(status_filter)::text='archived'
      AND registration.status='archived'
      AND COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)=caller.id
    )
    OR (
      sqlc.arg(status_filter)::text='all'
      AND (
        (
          registration.status='active'
          AND (
            registration.visibility_scope='workspace' OR
            COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)=caller.id OR
            EXISTS (
              SELECT 1
              FROM active_room_members caller_membership
              JOIN active_room_members agent_membership
                ON agent_membership.room_id=caller_membership.room_id
               AND agent_membership.actor_id=registration.actor_id
              WHERE caller_membership.actor_id=caller.id
            )
          )
        )
        OR (
          registration.status='archived'
          AND COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)=caller.id
        )
      )
    )
  )
  AND (
    sqlc.arg(purpose_filter)::text='' OR
    registration.helper_purpose=sqlc.arg(purpose_filter)::text
  )
  AND (
    sqlc.arg(search_query)::text='' OR
    strpos(lower(agent.display_name), lower(sqlc.arg(search_query)::text))>0 OR
    strpos(lower(registration.description), lower(sqlc.arg(search_query)::text))>0 OR
    strpos(lower(coalesce(agent.handle, '')), lower(sqlc.arg(search_query)::text))>0 OR
    (
      COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)=caller.id AND (
        strpos(
          lower(registration.helper_rule),
          lower(sqlc.arg(search_query)::text)
        )>0 OR
        EXISTS (
          SELECT 1
          FROM agent_knowledge_sources ks
          WHERE ks.tenant_id=registration.tenant_id
            AND ks.agent_actor_id=registration.actor_id
            AND strpos(
              lower(ks.title),
              lower(sqlc.arg(search_query)::text)
            )>0
        )
      )
    )
  )
  AND (
    sqlc.arg(cursor)::text='' OR
    (registration.created_at,registration.actor_id)>(
      SELECT created_at,actor_id
      FROM agent_registrations
      WHERE actor_id=sqlc.arg(cursor)::text AND tenant_id=sqlc.arg(tenant_id)::text
    )
  )
ORDER BY registration.created_at,registration.actor_id
LIMIT sqlc.arg(page_limit)::int;

-- name: GetAgentRegistrationForUpdate :one
SELECT actor_id,tenant_id,agent_management_id,status,description,avatar_key,configuration_revision,instructions,runtime_model,runtime_reasoning_effort,
       computer_id,local_runtime_type,workspace_grant_id,
       created_by_actor_id,represented_human_actor_id,user_artifact_owner_actor_id,visibility_scope,agent_type,created_at,updated_at,
       runtime_configuration_revision,assignment_revision,follows_another_me_runtime,
       pending_runtime_type,pending_runtime_model,pending_runtime_reasoning_effort,
       archived_at,archived_by_actor_id,helper_purpose,helper_rule
FROM agent_registrations
WHERE actor_id=$1 AND tenant_id=$2
FOR UPDATE;

-- name: UpdateAgentActorDisplayName :execrows
UPDATE actors SET display_name=$3
WHERE id=$1 AND tenant_id=$2 AND kind='agent';

-- name: ApplyAgentProfileUpdate :execrows
-- A profile-only change: it advances the revision without
-- replacing the execution definition.
UPDATE agent_registrations
SET instructions=sqlc.arg(instructions)::text,
    description=sqlc.arg(description)::text,
    helper_purpose=sqlc.narg(helper_purpose)::text,
    helper_rule=sqlc.arg(helper_rule)::text,
    configuration_revision=configuration_revision+1,
    updated_at=now()
WHERE actor_id=sqlc.arg(actor_id)::text
  AND tenant_id=sqlc.arg(tenant_id)::text
  AND status='active'
  AND configuration_revision=sqlc.arg(expected_revision)::bigint;

-- name: HasAgentCreationNotice :one
SELECT EXISTS (
    SELECT 1 FROM messages
    WHERE room_id=sqlc.arg(room_id)::text AND author_actor_id=sqlc.arg(author_actor_id)::text
      AND message_kind='room_notice' AND room_seq IS NOT NULL
      AND notice->>'type'='agent_created' AND notice->'agent'->>'id'=sqlc.arg(agent_actor_id)::text
);

-- name: CountSponsorGeneralAgents :one
SELECT count(*)::bigint
FROM agent_registrations
WHERE tenant_id=sqlc.arg(tenant_id)::text
  AND COALESCE(user_artifact_owner_actor_id, represented_human_actor_id, created_by_actor_id)=sqlc.arg(sponsor_actor_id)::text
  AND agent_type='general'
  AND status='active';

-- name: ListSponsorRuntimeFollowerActorIDs :many
-- Active General Agents on the same Computer and workspace grant that follow
-- their Sponsor's Another Me runtime configuration, ordered by actor_id so
-- multi-Agent updates take locks in a consistent order.
SELECT actor_id
FROM agent_registrations
WHERE tenant_id=sqlc.arg(tenant_id)::text
  AND COALESCE(user_artifact_owner_actor_id, represented_human_actor_id, created_by_actor_id)=sqlc.arg(sponsor_actor_id)::text
  AND agent_type='general'
  AND status='active'
  AND follows_another_me_runtime=true
  AND computer_id=sqlc.arg(computer_id)::text
  AND workspace_grant_id=sqlc.arg(workspace_grant_id)::text
ORDER BY actor_id;

-- name: ApplyAgentConfigurationUpdate :execrows
-- A new Computer, local Runtime or workspace grant is a new Runtime
-- Assignment: its revision fences the Runners and Operations of the old one.
-- Applying an immediate configuration update also clears any superseded
-- deferred runtime switch target.
UPDATE agent_registrations
SET description=sqlc.arg(description)::text,runtime_model=sqlc.arg(runtime_model)::text,
    runtime_reasoning_effort=sqlc.narg(runtime_reasoning_effort)::text,
    assignment_revision=assignment_revision+CASE WHEN
        computer_id IS DISTINCT FROM sqlc.arg(computer_id)::text
        OR local_runtime_type IS DISTINCT FROM sqlc.arg(local_runtime_type)::text
        OR workspace_grant_id IS DISTINCT FROM sqlc.arg(workspace_grant_id)::text
        THEN 1 ELSE 0 END,
    computer_id=sqlc.arg(computer_id)::text,local_runtime_type=sqlc.arg(local_runtime_type)::text,
    workspace_grant_id=sqlc.arg(workspace_grant_id)::text,
    configuration_revision=sqlc.arg(next_revision)::bigint,
    runtime_configuration_revision=sqlc.arg(next_revision)::bigint,
    instructions=sqlc.arg(instructions)::text,
    helper_purpose=sqlc.narg(helper_purpose)::text,
    helper_rule=sqlc.arg(helper_rule)::text,
    follows_another_me_runtime=sqlc.arg(follows_another_me_runtime)::boolean,
    pending_runtime_type=NULL,
    pending_runtime_model=NULL,
    pending_runtime_reasoning_effort=NULL,
    updated_at=now()
WHERE actor_id=sqlc.arg(actor_id)::text AND tenant_id=sqlc.arg(tenant_id)::text AND status='active'
  AND configuration_revision=sqlc.arg(expected_revision)::bigint;

-- name: OverwriteImportedAgentRegistrationProfile :execrows
-- Overwrites an active General Agent's profile fields during package import
-- while preserving its existing Runtime placement (used when no target Runtime
-- is available or selected).
UPDATE agent_registrations
SET description=sqlc.arg(description)::text,
    instructions=sqlc.arg(instructions)::text,
    visibility_scope=sqlc.arg(visibility_scope)::text,
    inherit_shared_mcps=sqlc.arg(inherit_shared_mcps)::boolean,
    configuration_revision=configuration_revision+1,
    updated_at=clock_timestamp()
WHERE actor_id=sqlc.arg(actor_id)::text
  AND tenant_id=sqlc.arg(tenant_id)::text
  AND status='active'
  AND agent_type<>'anotherme';

-- name: OverwriteImportedAgentRegistrationWithRuntime :execrows
-- Overwrites an active General Agent's profile and target Runtime placement
-- during package import. Advances assignment_revision when the Computer, local
-- Runtime, or workspace grant changes, advances runtime_configuration_revision
-- when any runtime setting changes, and clears superseded deferred switches.
UPDATE agent_registrations
SET description=sqlc.arg(description)::text,
    instructions=sqlc.arg(instructions)::text,
    visibility_scope=sqlc.arg(visibility_scope)::text,
    inherit_shared_mcps=sqlc.arg(inherit_shared_mcps)::boolean,
    assignment_revision=assignment_revision+CASE WHEN
        computer_id IS DISTINCT FROM sqlc.arg(computer_id)::text
        OR local_runtime_type IS DISTINCT FROM sqlc.arg(local_runtime_type)::text
        OR workspace_grant_id IS DISTINCT FROM sqlc.arg(workspace_grant_id)::text
        THEN 1 ELSE 0 END,
    runtime_configuration_revision=CASE WHEN
        computer_id IS DISTINCT FROM sqlc.arg(computer_id)::text
        OR local_runtime_type IS DISTINCT FROM sqlc.arg(local_runtime_type)::text
        OR workspace_grant_id IS DISTINCT FROM sqlc.arg(workspace_grant_id)::text
        OR runtime_model IS DISTINCT FROM sqlc.arg(runtime_model)::text
        OR runtime_reasoning_effort IS DISTINCT FROM sqlc.narg(runtime_reasoning_effort)::text
        OR follows_another_me_runtime IS DISTINCT FROM sqlc.arg(follows_another_me_runtime)::boolean
        THEN configuration_revision+1
        ELSE runtime_configuration_revision END,
    computer_id=sqlc.arg(computer_id)::text,
    workspace_grant_id=sqlc.arg(workspace_grant_id)::text,
    local_runtime_type=sqlc.arg(local_runtime_type)::text,
    runtime_model=sqlc.arg(runtime_model)::text,
    runtime_reasoning_effort=sqlc.narg(runtime_reasoning_effort)::text,
    follows_another_me_runtime=sqlc.arg(follows_another_me_runtime)::boolean,
    configuration_revision=configuration_revision+1,
    pending_runtime_type=NULL,
    pending_runtime_model=NULL,
    pending_runtime_reasoning_effort=NULL,
    updated_at=clock_timestamp()
WHERE actor_id=sqlc.arg(actor_id)::text
  AND tenant_id=sqlc.arg(tenant_id)::text
  AND status='active'
  AND agent_type<>'anotherme';

-- name: SetAgentPendingRuntimeSwitch :execrows
UPDATE agent_registrations
SET pending_runtime_type=sqlc.arg(pending_runtime_type)::text,
    pending_runtime_model=sqlc.arg(pending_runtime_model)::text,
    pending_runtime_reasoning_effort=sqlc.narg(pending_runtime_reasoning_effort)::text,
    updated_at=now()
WHERE actor_id=sqlc.arg(actor_id)::text
  AND tenant_id=sqlc.arg(tenant_id)::text
  AND status='active';

-- name: ClearAgentPendingRuntimeSwitch :execrows
UPDATE agent_registrations
SET pending_runtime_type=NULL,
    pending_runtime_model=NULL,
    pending_runtime_reasoning_effort=NULL,
    updated_at=now()
WHERE actor_id=sqlc.arg(actor_id)::text
  AND tenant_id=sqlc.arg(tenant_id)::text
  AND status='active'
  AND pending_runtime_type IS NOT NULL;

-- name: HasPendingAgentRuntimeSwitch :one
SELECT EXISTS (
  SELECT 1 FROM agent_registrations
  WHERE tenant_id=sqlc.arg(tenant_id)::text
    AND actor_id=sqlc.arg(actor_id)::text
    AND status='active'
    AND pending_runtime_type IS NOT NULL
)::boolean;

-- name: ListAgentsWithPendingRuntimeSwitch :many
SELECT tenant_id, actor_id
FROM agent_registrations
WHERE status='active'
  AND pending_runtime_type IS NOT NULL
ORDER BY tenant_id, actor_id;

-- name: ListComputerAgentModelStatuses :many
SELECT COALESCE(registration.agent_management_id,'')::text AS agent_management_id,
       registration.actor_id,
       actor.display_name,
       registration.agent_type,
       COALESCE(registration.local_runtime_type,'')::text AS local_runtime_type,
       registration.runtime_model,
       registration.runtime_reasoning_effort,
       registration.configuration_revision,
       registration.follows_another_me_runtime,
       registration.pending_runtime_type,
       registration.pending_runtime_model,
       registration.pending_runtime_reasoning_effort,
       EXISTS (
         SELECT 1 FROM agent_execution_contexts context
         WHERE context.tenant_id=registration.tenant_id
           AND context.agent_actor_id=registration.actor_id
           AND (EXISTS (SELECT 1 FROM agent_local_runs run
                        WHERE run.context_key=context.context_key AND run.status='running')
             OR EXISTS (SELECT 1 FROM agent_runtime_inputs input
                        WHERE input.context_key=context.context_key AND input.status='steering'))
       )::boolean AS busy
FROM agent_registrations registration
JOIN actors actor
  ON actor.id=registration.actor_id
 AND actor.tenant_id=registration.tenant_id
WHERE registration.tenant_id=sqlc.arg(tenant_id)::text
  AND COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)=sqlc.arg(owner_actor_id)::text
  AND registration.computer_id=sqlc.arg(computer_id)::text
  AND registration.status='active'
ORDER BY CASE WHEN registration.agent_type='anotherme' THEN 0 ELSE 1 END,
         lower(actor.display_name),
         registration.actor_id;

-- name: UpdateAgentRegistrationAvatarKey :exec
UPDATE agent_registrations
SET avatar_key=sqlc.arg(avatar_key)::text,updated_at=now()
WHERE actor_id=sqlc.arg(actor_id)::text AND tenant_id=sqlc.arg(tenant_id)::text;

-- name: UpsertAgentAvatarImage :exec
UPDATE agent_registrations
SET avatar_image=sqlc.arg(avatar_image)::text,avatar_updated_at=now()
WHERE actor_id=sqlc.arg(actor_id)::text AND tenant_id=sqlc.arg(tenant_id)::text;

-- name: DeleteAgentAvatarImage :exec
UPDATE agent_registrations
SET avatar_image=NULL,avatar_updated_at=NULL
WHERE actor_id=sqlc.arg(actor_id)::text AND tenant_id=sqlc.arg(tenant_id)::text;

-- name: ResetAgentRegistrationAvatar :exec
UPDATE agent_registrations
SET avatar_key=NULL,avatar_image=NULL,avatar_updated_at=NULL
WHERE actor_id=sqlc.arg(actor_id)::text AND tenant_id=sqlc.arg(tenant_id)::text;

-- Agent directories carry only each image's version; the bytes are fetched by
-- URL, once per version.
-- name: ListAgentAvatarImageVersions :many
SELECT actor_id,avatar_updated_at::timestamptz AS updated_at
FROM agent_registrations
WHERE tenant_id=sqlc.arg(tenant_id)::text AND actor_id=ANY(sqlc.arg(actor_ids)::text[])
  AND avatar_image IS NOT NULL;

-- The image is visible exactly when its Agent is in the caller's Tenant Agent
-- directory (ListTenantAgentsForAccount).
-- name: GetVisibleAgentAvatarImage :one
SELECT registration.avatar_image::text AS avatar_image,registration.avatar_updated_at::timestamptz AS updated_at
FROM agent_registrations registration
JOIN actors caller
  ON caller.tenant_id=registration.tenant_id
 AND caller.account_id=sqlc.arg(account_id)::text
 AND caller.kind='human'
WHERE registration.tenant_id=sqlc.arg(tenant_id)::text
  AND registration.actor_id=sqlc.arg(actor_id)::text
  AND registration.avatar_image IS NOT NULL
  AND (
    (
      registration.status='active'
      AND (
        registration.visibility_scope='workspace' OR
        COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)=caller.id OR
        EXISTS (
          SELECT 1
          FROM active_room_members caller_membership
          JOIN active_room_members agent_membership
            ON agent_membership.room_id=caller_membership.room_id
           AND agent_membership.actor_id=registration.actor_id
          WHERE caller_membership.actor_id=caller.id
        )
      )
    )
    OR (
      registration.status='archived'
      AND (
        COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)=caller.id OR
        EXISTS (
          SELECT 1
          FROM active_room_members caller_membership
          JOIN active_room_members agent_membership
            ON agent_membership.room_id=caller_membership.room_id
           AND agent_membership.actor_id=registration.actor_id
          WHERE caller_membership.actor_id=caller.id
        )
      )
    )
  );

-- name: ListLocalAgentComputerObservations :many
SELECT registration.actor_id, computer.computer_id, computer.display_name,
       computer.status, computer.runtime_diagnostics, computer.last_seen_at
FROM agent_registrations registration
JOIN local_computers computer ON computer.computer_id=registration.computer_id
  AND computer.owner_tenant_id=registration.tenant_id
  AND computer.owner_actor_id=COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)
WHERE registration.tenant_id=sqlc.arg(tenant_id)::text
  AND registration.actor_id=ANY(sqlc.arg(actor_ids)::text[])
  AND computer.status<>'removed';

-- name: IsActiveRoomMember :one
SELECT EXISTS(
  SELECT 1 FROM active_room_members
  WHERE room_id=sqlc.arg(room_id)::text AND tenant_id=sqlc.arg(tenant_id)::text AND actor_id=sqlc.arg(actor_id)::text
)::boolean;

-- name: IsTenantDirectRoom :one
SELECT EXISTS(
  SELECT 1 FROM rooms r
  LEFT JOIN rooms parent
    ON parent.id=r.side_chat_of_room_id
   AND parent.tenant_id=r.tenant_id
  WHERE r.id=sqlc.arg(room_id)::text
    AND r.tenant_id=sqlc.arg(tenant_id)::text
    AND (
      r.direct_agent_actor_id IS NOT NULL
      OR r.channel_agent_actor_id IS NOT NULL
      OR (
        r.side_chat_of_room_id IS NOT NULL
        AND parent.direct_agent_actor_id IS NOT NULL
      )
    )
)::boolean;

-- name: GetAgentLocalComputerPlacement :one
-- The Computer an Agent runs on, while its Sponsor still owns it.
SELECT registration.computer_id::text AS computer_id, computer.owner_actor_id
FROM agent_registrations registration
JOIN local_computers computer
  ON computer.computer_id=registration.computer_id AND computer.removed_at IS NULL
 AND computer.owner_tenant_id=registration.tenant_id AND computer.owner_actor_id=COALESCE(registration.user_artifact_owner_actor_id, registration.represented_human_actor_id, registration.created_by_actor_id)
WHERE registration.actor_id=sqlc.arg(actor_id)::text AND registration.tenant_id=sqlc.arg(tenant_id)::text
  AND coalesce(registration.computer_id,'')<>'';
