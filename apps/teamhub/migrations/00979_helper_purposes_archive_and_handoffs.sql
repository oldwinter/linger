-- +goose Up
-- Support Helper purposes, reversible Helper-level archiving, Helper-scoped
-- knowledge sources, and confirmed selective experience handoffs.

ALTER TABLE public.agent_registrations
    DROP CONSTRAINT agent_registrations_status_check;

ALTER TABLE public.agent_registrations
    ADD COLUMN archived_at timestamp with time zone NULL,
    ADD COLUMN archived_by_actor_id text NULL,
    ADD COLUMN helper_purpose text NULL,
    ADD COLUMN helper_rule text NOT NULL DEFAULT '';

ALTER TABLE public.agent_registrations
    ADD CONSTRAINT agent_registrations_status_check
        CHECK (status IN ('active', 'archived', 'revoked')),
    ADD CONSTRAINT agent_registrations_archive_shape
        CHECK (
            ((status = 'archived') = (archived_at IS NOT NULL))
            AND ((archived_at IS NULL) = (archived_by_actor_id IS NULL))
            AND (status <> 'archived' OR agent_type <> 'anotherme')
        ),
    ADD CONSTRAINT agent_registrations_archived_by_actor_fk
        FOREIGN KEY (archived_by_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id),
    ADD CONSTRAINT agent_registrations_helper_purpose_check
        CHECK (helper_purpose IS NULL OR helper_purpose IN ('one_time_goal', 'ongoing_help', 'on_demand_qa')),
    ADD CONSTRAINT agent_registrations_helper_rule_check
        CHECK (char_length(helper_rule) <= 2000);

CREATE INDEX agent_registrations_tenant_archived_idx
    ON public.agent_registrations (tenant_id, created_by_actor_id, archived_at DESC, actor_id)
    WHERE status = 'archived';

CREATE TABLE public.helper_handoffs (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    source_agent_actor_id text NOT NULL,
    source_work_item_id text NULL,
    target_agent_actor_id text NOT NULL,
    initiated_by_actor_id text NOT NULL,
    mode text NOT NULL CHECK (mode IN ('to_existing_helper', 'to_new_helper')),
    confirmed_payload_sha256 text NOT NULL CHECK (confirmed_payload_sha256 ~ '^[0-9a-f]{64}$'),
    items_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(items_json) = 'array'),
    created_knowledge_source_ids text[] NOT NULL DEFAULT ARRAY[]::text[],
    idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 200),
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (id, tenant_id),
    CONSTRAINT helper_handoffs_source_agent_fk
        FOREIGN KEY (source_agent_actor_id, tenant_id) REFERENCES public.agent_registrations(actor_id, tenant_id),
    CONSTRAINT helper_handoffs_target_agent_fk
        FOREIGN KEY (target_agent_actor_id, tenant_id) REFERENCES public.agent_registrations(actor_id, tenant_id),
    CONSTRAINT helper_handoffs_initiator_fk
        FOREIGN KEY (initiated_by_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id),
    CONSTRAINT helper_handoffs_source_work_item_fk
        FOREIGN KEY (source_work_item_id, tenant_id) REFERENCES public.work_items(id, tenant_id) ON DELETE SET NULL (source_work_item_id)
);

CREATE UNIQUE INDEX helper_handoffs_idempotency_idx
    ON public.helper_handoffs (tenant_id, initiated_by_actor_id, idempotency_key);

CREATE INDEX helper_handoffs_source_agent_idx
    ON public.helper_handoffs (tenant_id, source_agent_actor_id, created_at DESC, id DESC);

CREATE INDEX helper_handoffs_target_agent_idx
    ON public.helper_handoffs (tenant_id, target_agent_actor_id, created_at DESC, id DESC);

CREATE TABLE public.agent_knowledge_sources (
    id text PRIMARY KEY,
    tenant_id text NOT NULL,
    agent_actor_id text NOT NULL,
    source_kind text NOT NULL CHECK (source_kind IN ('note', 'document', 'wiki_page')),
    title text NOT NULL CHECK (char_length(btrim(title)) >= 1 AND char_length(title) <= 200),
    content text NOT NULL DEFAULT '' CHECK (char_length(content) <= 8000),
    document_id text NULL,
    wiki_page_key text NULL,
    provenance_label text NOT NULL DEFAULT '' CHECK (char_length(provenance_label) <= 200),
    source_handoff_id text NULL,
    source_agent_actor_id text NULL,
    source_work_item_id text NULL,
    created_by_actor_id text NOT NULL,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT agent_knowledge_sources_shape_check CHECK (
        (
            source_kind = 'note'
            AND char_length(btrim(content)) >= 1
            AND document_id IS NULL
            AND wiki_page_key IS NULL
        )
        OR (
            source_kind = 'document'
            AND document_id IS NOT NULL
            AND wiki_page_key IS NULL
        )
        OR (
            source_kind = 'wiki_page'
            AND wiki_page_key IS NOT NULL
            AND char_length(btrim(wiki_page_key)) BETWEEN 1 AND 512
            AND position('*' in wiki_page_key) = 0
            AND position('..' in wiki_page_key) = 0
            AND document_id IS NULL
        )
    ),
    CONSTRAINT agent_knowledge_sources_agent_fk
        FOREIGN KEY (agent_actor_id, tenant_id) REFERENCES public.agent_registrations(actor_id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT agent_knowledge_sources_document_fk
        FOREIGN KEY (document_id, tenant_id) REFERENCES public.documents(id, tenant_id) ON DELETE CASCADE,
    CONSTRAINT agent_knowledge_sources_creator_fk
        FOREIGN KEY (created_by_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id),
    CONSTRAINT agent_knowledge_sources_handoff_fk
        FOREIGN KEY (source_handoff_id, tenant_id) REFERENCES public.helper_handoffs(id, tenant_id) ON DELETE SET NULL (source_handoff_id),
    CONSTRAINT agent_knowledge_sources_source_agent_fk
        FOREIGN KEY (source_agent_actor_id, tenant_id) REFERENCES public.agent_registrations(actor_id, tenant_id) ON DELETE SET NULL (source_agent_actor_id),
    CONSTRAINT agent_knowledge_sources_source_work_item_fk
        FOREIGN KEY (source_work_item_id, tenant_id) REFERENCES public.work_items(id, tenant_id) ON DELETE SET NULL (source_work_item_id)
);

CREATE INDEX agent_knowledge_sources_agent_idx
    ON public.agent_knowledge_sources (tenant_id, agent_actor_id, created_at DESC, id DESC);

CREATE UNIQUE INDEX agent_knowledge_sources_document_unique_idx
    ON public.agent_knowledge_sources (tenant_id, agent_actor_id, document_id)
    WHERE source_kind = 'document' AND document_id IS NOT NULL;

CREATE UNIQUE INDEX agent_knowledge_sources_wiki_unique_idx
    ON public.agent_knowledge_sources (tenant_id, agent_actor_id, wiki_page_key)
    WHERE source_kind = 'wiki_page' AND wiki_page_key IS NOT NULL;

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.agent_context_can_receive_inbox(p_context text, p_inbox text) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
 SELECT EXISTS(SELECT 1 FROM agent_execution_contexts context WHERE context.context_key=p_context AND context.terminal_reason IS NULL
  AND EXISTS(SELECT 1 FROM agent_registrations reg WHERE reg.actor_id=context.agent_actor_id AND reg.tenant_id=context.tenant_id AND reg.status='active')
  AND actor_can_read_inbox(context.tenant_id,context.agent_actor_id,p_inbox)
  AND NOT (left(p_inbox,5)='room:' AND (
    EXISTS(SELECT 1 FROM rooms thread WHERE thread.id=substring(p_inbox FROM 6) AND thread.tenant_id=context.tenant_id AND thread.parent_room_id IS NOT NULL)
    OR EXISTS(SELECT 1 FROM work_item_room_links link JOIN work_items item ON item.id=link.work_item_id AND item.tenant_id=link.tenant_id AND item.kind='task'
      WHERE link.room_id=substring(p_inbox FROM 6) AND link.tenant_id=context.tenant_id AND link.link_type='work')))
  AND CASE
  WHEN left(p_inbox,5)='meta:' THEN context.context_kind='alter_ego' AND context.task_id IS NOT NULL AND p_inbox='meta:'||context.agent_actor_id||':'||context.task_id
    AND EXISTS(SELECT 1 FROM work_items item JOIN task_execution_participants participant ON participant.task_id=item.id AND participant.tenant_id=item.tenant_id AND participant.generation=item.task_execution_generation AND participant.actor_id=context.agent_actor_id AND participant.agent_management_id=context.agent_management_id WHERE item.id=context.task_id AND item.tenant_id=context.tenant_id AND item.archived_at IS NULL)
  WHEN left(p_inbox,9)='taskmeta:' THEN context.context_kind='meta' AND EXISTS(SELECT 1 FROM task_meta_callbacks callback JOIN work_items item ON item.id=callback.task_id AND item.tenant_id=callback.tenant_id AND item.task_execution_generation=callback.generation AND item.archived_at IS NULL WHERE callback.task_id=substring(p_inbox FROM 10) AND callback.tenant_id=context.tenant_id AND callback.coordinator_actor_id=context.agent_actor_id AND callback.coordinator_context_key=p_context)
  WHEN left(p_inbox,5)='task:' THEN context.context_kind='meta' AND EXISTS(
    SELECT 1 FROM work_items item JOIN work_item_room_links link ON link.work_item_id=item.id AND link.tenant_id=item.tenant_id AND link.link_type='work'
    JOIN task_execution_generations generation ON generation.task_id=item.id AND generation.tenant_id=item.tenant_id AND generation.generation=item.task_execution_generation
    WHERE item.id=substring(p_inbox FROM 6) AND item.tenant_id=context.tenant_id AND item.archived_at IS NULL
    AND (generation.coordinator_context_key=p_context AND generation.coordinator_actor_id=context.agent_actor_id
     OR generation.coordinator_context_key IS NULL AND (context.room_id=link.room_id AND EXISTS(SELECT 1 FROM active_room_members membership WHERE membership.room_id=context.room_id AND membership.tenant_id=context.tenant_id AND membership.actor_id=context.agent_actor_id AND membership.membership_epoch_id=context.membership_epoch_id))))
  WHEN left(p_inbox,5)='room:' OR left(p_inbox,7)='thread:' THEN context.context_kind='meta'
    AND room_actor_participating(agent_inbox_resource_room(context.tenant_id,p_inbox),context.agent_actor_id)
    AND (context.room_id=collaboration_membership_room_id(agent_inbox_resource_room(context.tenant_id,p_inbox))
      AND EXISTS(SELECT 1 FROM active_room_members membership WHERE membership.room_id=context.room_id AND membership.tenant_id=context.tenant_id AND membership.actor_id=context.agent_actor_id AND membership.membership_epoch_id=context.membership_epoch_id))
    AND (left(p_inbox,7)<>'thread:' OR EXISTS(SELECT 1 FROM rooms thread JOIN messages root ON root.id=thread.root_message_id WHERE thread.id=substring(p_inbox FROM 8) AND thread.tenant_id=context.tenant_id AND (root.author_actor_id=context.agent_actor_id OR EXISTS(SELECT 1 FROM thread_room_list_actors listed WHERE listed.thread_room_id=thread.id AND listed.tenant_id=thread.tenant_id AND listed.actor_id=context.agent_actor_id))))
  ELSE false END);
$$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.agent_context_can_receive_inbox(p_context text, p_inbox text) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
 SELECT EXISTS(SELECT 1 FROM agent_execution_contexts context WHERE context.context_key=p_context AND context.terminal_reason IS NULL
  AND actor_can_read_inbox(context.tenant_id,context.agent_actor_id,p_inbox)
  AND NOT (left(p_inbox,5)='room:' AND (
    EXISTS(SELECT 1 FROM rooms thread WHERE thread.id=substring(p_inbox FROM 6) AND thread.tenant_id=context.tenant_id AND thread.parent_room_id IS NOT NULL)
    OR EXISTS(SELECT 1 FROM work_item_room_links link JOIN work_items item ON item.id=link.work_item_id AND item.tenant_id=link.tenant_id AND item.kind='task'
      WHERE link.room_id=substring(p_inbox FROM 6) AND link.tenant_id=context.tenant_id AND link.link_type='work')))
  AND CASE
  WHEN left(p_inbox,5)='meta:' THEN context.context_kind='alter_ego' AND context.task_id IS NOT NULL AND p_inbox='meta:'||context.agent_actor_id||':'||context.task_id
    AND EXISTS(SELECT 1 FROM work_items item JOIN task_execution_participants participant ON participant.task_id=item.id AND participant.tenant_id=item.tenant_id AND participant.generation=item.task_execution_generation AND participant.actor_id=context.agent_actor_id AND participant.agent_management_id=context.agent_management_id WHERE item.id=context.task_id AND item.tenant_id=context.tenant_id AND item.archived_at IS NULL)
  WHEN left(p_inbox,9)='taskmeta:' THEN context.context_kind='meta' AND EXISTS(SELECT 1 FROM task_meta_callbacks callback JOIN work_items item ON item.id=callback.task_id AND item.tenant_id=callback.tenant_id AND item.task_execution_generation=callback.generation AND item.archived_at IS NULL WHERE callback.task_id=substring(p_inbox FROM 10) AND callback.tenant_id=context.tenant_id AND callback.coordinator_actor_id=context.agent_actor_id AND callback.coordinator_context_key=p_context)
  WHEN left(p_inbox,5)='task:' THEN context.context_kind='meta' AND EXISTS(
    SELECT 1 FROM work_items item JOIN work_item_room_links link ON link.work_item_id=item.id AND link.tenant_id=item.tenant_id AND link.link_type='work'
    JOIN task_execution_generations generation ON generation.task_id=item.id AND generation.tenant_id=item.tenant_id AND generation.generation=item.task_execution_generation
    WHERE item.id=substring(p_inbox FROM 6) AND item.tenant_id=context.tenant_id AND item.archived_at IS NULL
    AND (generation.coordinator_context_key=p_context AND generation.coordinator_actor_id=context.agent_actor_id
     OR generation.coordinator_context_key IS NULL AND (context.room_id=link.room_id AND EXISTS(SELECT 1 FROM active_room_members membership WHERE membership.room_id=context.room_id AND membership.tenant_id=context.tenant_id AND membership.actor_id=context.agent_actor_id AND membership.membership_epoch_id=context.membership_epoch_id))))
  WHEN left(p_inbox,5)='room:' OR left(p_inbox,7)='thread:' THEN context.context_kind='meta'
    AND room_actor_participating(agent_inbox_resource_room(context.tenant_id,p_inbox),context.agent_actor_id)
    AND (context.room_id=collaboration_membership_room_id(agent_inbox_resource_room(context.tenant_id,p_inbox))
      AND EXISTS(SELECT 1 FROM active_room_members membership WHERE membership.room_id=context.room_id AND membership.tenant_id=context.tenant_id AND membership.actor_id=context.agent_actor_id AND membership.membership_epoch_id=context.membership_epoch_id))
    AND (left(p_inbox,7)<>'thread:' OR EXISTS(SELECT 1 FROM rooms thread JOIN messages root ON root.id=thread.root_message_id WHERE thread.id=substring(p_inbox FROM 8) AND thread.tenant_id=context.tenant_id AND (root.author_actor_id=context.agent_actor_id OR EXISTS(SELECT 1 FROM thread_room_list_actors listed WHERE listed.thread_room_id=thread.id AND listed.tenant_id=thread.tenant_id AND listed.actor_id=context.agent_actor_id))))
  ELSE false END);
$$;
-- +goose StatementEnd

DROP TABLE IF EXISTS public.agent_knowledge_sources;
DROP TABLE IF EXISTS public.helper_handoffs;
DROP INDEX IF EXISTS public.agent_registrations_tenant_archived_idx;

UPDATE public.agent_registrations
SET status = 'active',
    archived_at = NULL,
    archived_by_actor_id = NULL
WHERE status = 'archived';

ALTER TABLE public.agent_registrations
    DROP CONSTRAINT IF EXISTS agent_registrations_helper_rule_check,
    DROP CONSTRAINT IF EXISTS agent_registrations_helper_purpose_check,
    DROP CONSTRAINT IF EXISTS agent_registrations_archived_by_actor_fk,
    DROP CONSTRAINT IF EXISTS agent_registrations_archive_shape,
    DROP CONSTRAINT IF EXISTS agent_registrations_status_check;

ALTER TABLE public.agent_registrations
    DROP COLUMN IF EXISTS helper_rule,
    DROP COLUMN IF EXISTS helper_purpose,
    DROP COLUMN IF EXISTS archived_by_actor_id,
    DROP COLUMN IF EXISTS archived_at;

ALTER TABLE public.agent_registrations
    ADD CONSTRAINT agent_registrations_status_check
        CHECK (status = ANY (ARRAY['active'::text, 'revoked'::text]));
